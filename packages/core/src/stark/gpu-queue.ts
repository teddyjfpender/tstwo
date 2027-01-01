/// <reference types="@webgpu/types" />
import { domainCache } from './domains';
import type { Domain } from './math';
import {
  fftTileLog, Kernel, readbackBatches, residentCopies,
  ScanPhase, type Copy, type Input, type Pass, type DispatchOptions,
} from './tiles';
import {
  transformShader,
  radix4Shader,
  treeShader,
  airShader,
  quotientShader,
  foldShader,
  scanShader,
  previousShader,
  sampleShader,
  sumShader,
  localTransformShader,
  scatterShader,
  grindShader,
  constraintsShader,
} from './shaders';

// One queue belongs to one dedicated prover worker. Pipeline and constant
// buffers live for the worker's lifetime. Saved witness buffers are proof-local.
export async function deviceQueue(required: boolean, immutable?: WeakSet<Uint32Array>, domains = domainCache) {
  let device: GPUDevice | undefined;
  let pipelines: GPUComputePipeline[] = [];
  const stats = {
    trees: 0,
    transforms: 0,
    scan: 0,
    air: 0,
    quotient: 0,
    fold: 0,
    failures: 0,
    bufferBytes: 0,
    readBytes: 0,
    readByStage: Array<number>(10).fill(0),
    sample: 0,
    sampleBatches: 0,
    grind: 0,
    peakResident: 0,
    deviceCopies: 0,
    uploadBytes: 0,
    twiddleBytes: 0,
    publicTableBytes: 0,
  };
  try {
    const gpu = (globalThis.navigator as { gpu?: GPU } | undefined)?.gpu;
    const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw Error('WebGPU unavailable');
    // Software WebGPU can be considerably slower than the existing SIMD path.
    const info = adapter.info;
    const fallback = info?.isFallbackAdapter ?? ('isFallbackAdapter' in adapter && adapter.isFallbackAdapter);
    const software = /swiftshader|llvmpipe|software/i.test(`${info?.architecture} ${info?.description}`);
    if (!required && (fallback || software))
      throw Error('software adapter');
    device = await adapter.requestDevice();
    const d = device;
    const sources: Record<Kernel, string> = {
      [Kernel.Tree]: treeShader,
      [Kernel.Transform]: transformShader,
      [Kernel.Radix4]: radix4Shader,
      [Kernel.Air]: airShader,
      [Kernel.Quotient]: quotientShader,
      [Kernel.Fold]: foldShader,
      [Kernel.Scan]: scanShader,
      [Kernel.Previous]: previousShader,
      [Kernel.Sample]: sampleShader,
      [Kernel.Sum]: sumShader,
      [Kernel.LocalTransform]: localTransformShader,
      [Kernel.Scatter]: scatterShader,
      [Kernel.Grind]: grindShader,
      [Kernel.Constraints]: constraintsShader,
    };
    pipelines = await Promise.all(
      Object.values(sources).map((code) =>
        d.createComputePipelineAsync({
          layout: 'auto',
          compute: {
            module: d.createShaderModule({ code }),
            entryPoint: 'main',
          },
        }),
      ),
    );
  } catch (e) {
    device?.destroy();
    device = undefined;
    if (required) throw e;
  }

  const pool: GPUBuffer[] = [];
  const limit = device
    ? Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) / 4
    : 0;
  const fits = (n: number) => Math.ceil(n / 128) <= (device?.limits.maxComputeWorkgroupsPerDimension ?? 0);
  // A view is a proof-local handle until a CPU consumer explicitly requests it.
  const saved = new Map<Uint32Array, { buffer: GPUBuffer; stride: number }>();
  let retain = false,
    live = 0;
  // Keep two bounded banks for canonical twiddles and private immutable
  // preprocessing. Inline short stages to avoid a copy per butterfly stride.
  // All lookup keys are object identities, never just shapes or lengths.
  const publicTables = new Map<Uint32Array, GPUBuffer>();
  const twiddleTables = new Map<Uint32Array, GPUBuffer>();
  let peakLog = domains.peakLog;
  let queuedBytes = 0;
  let scoped = false;
  function begin() {
    if (scoped) return;
    device!.pushErrorScope('validation');
    device!.pushErrorScope('out-of-memory');
    scoped = true;
  }
  function clearTables(tables: Map<Uint32Array, GPUBuffer>) {
    for (const buffer of tables.values()) buffer.destroy();
    tables.clear();
  }
  function close() {
    for (const buffer of pool) buffer.destroy();
    pool.length = 0;
    clearTables(twiddleTables);
    clearTables(publicTables);
    device?.destroy();
    device = undefined;
  }
  function fail() {
    if (!device) return;
    stats.failures++;
    close();
  }
  // Device-only submissions can share scopes. Check them before returning
  // host data and when the generator finishes, including early exits.
  async function flush() {
    if (!scoped) return;
    scoped = false;
    const d = device!;
    try {
      const [oom, invalid] = await Promise.all([d.popErrorScope(), d.popErrorScope()]);
      if (oom || invalid) throw Error((oom ?? invalid)!.message);
    } catch (e) {
      fail();
      throw e;
    }
  }

  async function abort() {
    try {
      await flush();
    } catch {
      // Preserve the original encoding error and its fallback policy.
    }
    fail();
  }
  async function read(buffer: GPUBuffer, bytes: number) {
    // Queue validation overlaps the device copy. Finish both operations
    // before reusing staging memory, including the device loss path.
    const results = await Promise.allSettled([buffer.mapAsync(GPUMapMode.READ, 0, bytes), flush()]);
    for (const result of results) {
      if (result.status === 'rejected') {
        fail();
        throw result.reason;
      }
    }
  }

  function remember(v: Uint32Array, kind: 'twiddleBytes' | 'publicTableBytes') {
    const tables = kind === 'twiddleBytes' ? twiddleTables : publicTables;
    if (tables.has(v)) return true;
    if (v.length < 4096 || stats[kind] + v.byteLength > 64 * 1024 * 1024 ||
        v.byteLength > device!.limits.maxBufferSize) return false;
    begin();
    const d = device!;
    const buffer = d.createBuffer({
      size: v.byteLength, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    d.queue.writeBuffer(buffer, 0, v);
    queuedBytes += v.byteLength;
    stats.uploadBytes += v.byteLength;
    stats[kind] += v.byteLength;
    tables.set(v, buffer);
    return true;
  }
  function cache(domain: Domain, spans: Copy[]) {
    if (!retain || !domains.reusableDomain(domain)) return;
    if (peakLog !== domains.peakLog) {
      // Submitted commands keep their buffers alive. An unfinished pass
      // may still reference an older stage, so inline the remaining
      // stages in that case and retire the bank at the next dispatch.
      if (spans.some(([v]) => twiddleTables.has(v))) return;
      clearTables(twiddleTables);
      stats.twiddleBytes = 0;
      peakLog = domains.peakLog;
    }
    return (v: Uint32Array, offset: number) => {
      if (!domains.reusableDomain(domain) || !remember(v, 'twiddleBytes')) return false;
      spans.push([v, 0, offset, v.length]);
      return true;
    };
  }
  function resident(v: Uint32Array) {
    return saved.has(v) || twiddleTables.has(v) || publicTables.has(v) ||
      !!(retain && immutable?.has(v) && remember(v, 'publicTableBytes'));
  }
  const drop = (v: Uint32Array) => {
    saved.get(v)!.buffer.destroy();
    live -= v.byteLength;
    saved.delete(v);
  };
  function record(kind: number, size: number) {
    stats.readBytes += size;
    stats.readByStage[kind] = stats.readByStage[kind]! + size;
  }
  async function download(cols: Uint32Array[], open?: { qs: number[]; max: number }) {
    if (!saved.size) return;
    const d = device!;
    for (const { parts, bytes } of readbackBatches(cols, saved, d.limits.maxBufferSize, open)) {
      begin();
      const staging = d.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        const encoder = d.createCommandEncoder();
        let at = 0;
        for (const [v, offset, length] of parts) {
          encoder.copyBufferToBuffer(saved.get(v)!.buffer, offset * 4, staging, at, length * 4);
          at += length * 4;
        }
        d.queue.submit([encoder.finish()]);
        await read(staging, bytes);
        const words = new Uint32Array(staging.getMappedRange());
        at = 0;
        for (const [v, offset, length] of parts) {
          v.set(words.subarray(at, at + length), offset);
          at += length;
        }
        record(open ? 7 : 6, bytes);
      } finally {
        staging.destroy();
      }
    }
    // A single source can contribute to more than one batch of openings.
    for (const v of cols) if (saved.has(v)) drop(v);
  }
  async function dispatch(
    kind: Kernel,
    data: Uint32Array,
    aux: Uint32Array,
    passes: Pass[],
    count: number,
    arena = data.byteLength,
    inputs: Input[] = [],
    save: Copy[] = [],
    { previous = [], twiddles = [], zeroTail, batch }: DispatchOptions = {},
  ) {
    begin();
    const d = device!;
    const alloc = (slot: number, size: number, usage: number) => {
      let buffer = pool[slot];
      if (!buffer || buffer.size < size) {
        buffer?.destroy();
        buffer = pool[slot] = d.createBuffer({ size, usage });
      }
      return buffer;
    };
    const stride = Math.max(16, d.limits.minUniformBufferOffsetAlignment);
    const params = new Uint32Array((stride / 4) * (passes.length + previous.length));
    previous.forEach(([v, start, at, n], i) =>
      params.set([n, start, at, 33 - Math.log2(v.length)], ((passes.length + i) * stride) / 4),
    );
    passes.forEach(([n, x, y, z], i) => params.set([n, x, y, z], (i * stride) / 4));
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const a = alloc(0, arena, storage | GPUBufferUsage.COPY_SRC);
    // A trailing run of device copies needs storage but no host allocation.
    const auxSpans = kind === Kernel.Transform ? twiddles : inputs.concat(previous);
    const auxBytes = auxSpans.reduce((size, [, , offset, n]) =>
      Math.max(size, 4 * (offset + n)), aux.byteLength);
    const b = alloc(1, auxBytes, storage);
    const u = alloc(2, params.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const copies = retain ? residentCopies(save, d.limits.maxBufferSize) : [];
    const skip = copies.reduce((n, copy) => n + 4 * copy[3], 0);
    const bytes = data.byteLength - skip + (kind === Kernel.Quotient ? 4 : 0);
    if (kind !== Kernel.Tree && !copies.length) batch = undefined;
    const total = batch?.target.byteLength ?? bytes;
    const offset = (batch?.offset ?? 0) * 4;
    const out = alloc(3, Math.max(total, 4), GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    stats.bufferBytes = pool.reduce((sum, b) => sum + b.size, 0);
    if (kind === Kernel.Sample) {
      stats.sample += bytes;
      stats.sampleBatches++;
    }
    if (kind === Kernel.Grind) stats.grind++;
    record(kind === Kernel.Sample ? 8 : kind === Kernel.Grind ? 9 : kind, bytes);
    // Throttle only host uploads. Ordered dispatches can safely reuse the
    // arena without draining the queue between device-to-device copies.
    function write(buffer: GPUBuffer, src: Uint32Array, start: number, end: number) {
      if (start >= end) return;
      d.queue.writeBuffer(buffer, 4 * start, src, start, end - start);
      queuedBytes += 4 * (end - start);
      stats.uploadBytes += 4 * (end - start);
    }
    function upload(buffer: GPUBuffer, src: Uint32Array, length: number, spans: Input[]) {
      let pos = 0;
      for (const [, , offset, n] of spans) {
        write(buffer, src, pos, offset);
        pos = offset + n;
      }
      write(buffer, src, pos, length);
    }
    if (kind === Kernel.Transform) upload(a, data, aux[0] || data.length, inputs);
    upload(b, aux, aux.length, auxSpans);
    write(u, params, 0, params.length);
    const encoder = d.createCommandEncoder();
    if (kind === Kernel.Quotient) encoder.clearBuffer(a, data.byteLength, 4);
    if (kind === Kernel.Grind) encoder.clearBuffer(a, 0, 4);
    if (kind === Kernel.Scan && (passes[0]![3] as ScanPhase) === ScanPhase.Scatter) encoder.clearBuffer(a, 0, data.byteLength);
    for (const [v, , offset, len] of twiddles) {
      encoder.copyBufferToBuffer(twiddleTables.get(v)!, 0, b, 4 * offset, 4 * len);
      stats.deviceCopies += len * 4;
    }
    for (const [v, start, offset, len] of inputs) {
      if (!v) {
        encoder.clearBuffer(a, 4 * offset, 4 * len);
        continue;
      }
      const dest = kind === Kernel.Transform ? a : b;
      const source = saved.get(v)?.buffer ?? twiddleTables.get(v) ?? publicTables.get(v)!;
      encoder.copyBufferToBuffer(source, 4 * start, dest, 4 * offset, 4 * len);
      stats.deviceCopies += len * 4;
    }
    if (previous.length) {
      const gather = encoder.beginComputePass(),
        shader = pipelines[Kernel.Previous]!;
      gather.setPipeline(shader);
      for (const [i, [v, , , n]] of previous.entries()) {
        gather.setBindGroup(
          0,
          d.createBindGroup({
            layout: shader.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: b } },
              { binding: 1, resource: { buffer: saved.get(v)!.buffer } },
              { binding: 2, resource: { buffer: u, offset: (passes.length + i) * stride, size: 16 } },
            ],
          }),
        );
        gather.dispatchWorkgroups(Math.ceil(n / 128));
      }
      gather.end();
    }
    const pass = encoder.beginComputePass();

    for (const [i, descriptor] of passes.entries()) {
      const n = descriptor[0], stage = descriptor[4] ?? kind;
      const current = pipelines[stage]!;
      pass.setPipeline(current);
      pass.setBindGroup(
        0,
        d.createBindGroup({
          layout: current.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: a } },
            { binding: 1, resource: { buffer: b } },
            { binding: 2, resource: { buffer: u, offset: i * stride, size: 16 } },
          ],
        }),
      );
      const points = stage === Kernel.LocalTransform ? 2 ** fftTileLog :
        stage === Kernel.Radix4 ? 512 : stage === Kernel.Transform ? 256 : 128;
      pass.dispatchWorkgroups(Math.ceil(n / points), stage === Kernel.Scatter ? 1 : count);
    }
    pass.end();
    for (const [v, start, offset, len] of copies) {
      if (!saved.has(v)) {
        const buffer = d.createBuffer({
          size: v.byteLength,
          usage: GPUBufferUsage.COPY_SRC | storage,
        });
        // Fresh WebGPU buffers are zero-initialized, so ascending
        // coefficient merges can omit the untouched high-degree suffix.
        if (kind === Kernel.Sum && !zeroTail) write(buffer, v, len, v.length);
        saved.set(v, { buffer, stride: kind === Kernel.Quotient || kind === Kernel.Fold ? 4 : 1 });
        live += v.byteLength;
        stats.peakResident = Math.max(stats.peakResident, live);
      }
      encoder.copyBufferToBuffer(a, 4 * offset, saved.get(v)!.buffer, 4 * start, 4 * len);
    }
    const source = kind === Kernel.Transform ? 0 : kind === Kernel.Tree ? data.byteLength : skip;
    if (bytes) encoder.copyBufferToBuffer(a, source, out, offset, bytes);
    d.queue.submit([encoder.finish()]);
    // Tiles of one job are adjacent in the queue. Map only the final
    // tile so each proof stage pays just one round trip for all its data.
    const ready = bytes && offset + bytes === total;
    if (!ready && queuedBytes < 128 * 1024 * 1024) return;
    queuedBytes = 0;
    if (!ready) return d.queue.onSubmittedWorkDone();
    await read(out, total);
    try {
      const result = new Uint32Array(out.getMappedRange(0, total));
      if (kind === Kernel.Quotient && (batch ? result.some(Boolean) : result.at(-1))) throw Error('zero denominator');
      if (batch) batch.target.set(result);
      else data.set(kind === Kernel.Quotient ? result.subarray(0, -1) : result, kind === Kernel.Tree ? 0 : source / 4);
    } finally {
      out.unmap();
    }
  }

  return {
    get device() { return device; },
    get retain() { return retain; },
    set retain(value: boolean) { retain = value; },
    begin, flush, abort, close, stats, saved, drop, limit, fits, resident, cache, download, dispatch,
  };
}
