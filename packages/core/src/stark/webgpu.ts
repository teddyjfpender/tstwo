/// <reference types="@webgpu/types" />
import { inv } from './math';
import { Tree } from './merkle';
import { batchPlan, type Air, type Options } from './index';
import { execute, run, type Extended, type Plan, type TreeArgs, type Transform } from './plan';
import { compute, type Copy, type Pass } from './tiles';
import {
  transformShader,
  treeShader,
  airShader,
  quotientShader,
  foldShader,
  scanShader,
  previousShader,
  sampleShader,
  sumShader,
} from './shaders';

export interface DeviceOptions {
  /** Minimum leaves or extended field elements per GPU submission. */
  threshold?: number;
  /** Cap leaves per batch and process transforms one column at a time. */
  lowMemory?: boolean;
  /** Require a working GPU, including for tests on software adapters. */
  required?: boolean;
}

export async function createProver({
  threshold = 65536,
  lowMemory = false,
  required = false,
}: DeviceOptions = {}) {
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw Error('invalid threshold');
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
    readByStage: Array<number>(9).fill(0),
    sample: 0,
    peakResident: 0,
    deviceCopies: 0,
  };
  try {
    const gpu = (globalThis.navigator as { gpu?: GPU } | undefined)?.gpu;
    const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw Error('WebGPU unavailable');
    // Software WebGPU can be considerably slower than the existing SIMD path.
    const info = adapter.info;
    if (!required && (info?.isFallbackAdapter || /swiftshader|llvmpipe/i.test(info?.architecture ?? '')))
      throw Error('software adapter');
    device = await adapter.requestDevice();
    const d = device;
    pipelines = await Promise.all(
      [
        treeShader,
        transformShader,
        airShader,
        quotientShader,
        foldShader,
        scanShader,
        previousShader,
        sampleShader,
        sumShader,
      ].map((code) =>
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
    const parts: [Uint32Array, number, number][] = [];
    let bytes = 0;
    for (const v of new Set(cols)) {
      const item = saved.get(v);
      if (!item) continue;
      // Six discarded tree levels cover 64 leaves. A shorter FRI column
      // can request their sibling at the frontier, so fetch the aligned pair.
      const length = open ? 128 * item.stride : v.length;
      const shift = open ? open.max - Math.log2(v.length / item.stride) : 0;
      const offsets = open ? new Set(open.qs.map((i) => ((i >>> shift) & ~127) * item.stride)) : [0];
      for (const offset of offsets) {
        parts.push([v, offset, length]);
        bytes += length * 4;
      }
    }
    if (!bytes) return;
    const d = device!;
    const staging = d.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = d.createCommandEncoder();
      let at = 0;
      for (const [v, offset, length] of parts) {
        encoder.copyBufferToBuffer(saved.get(v)!.buffer, offset * 4, staging, at, length * 4);
        at += length * 4;
      }
      d.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(staging.getMappedRange());
      at = 0;
      for (const [v, offset, length] of parts) {
        v.set(words.subarray(at, at + length), offset);
        at += length;
      }
      record(open ? 7 : 6, bytes);
      for (const v of cols) if (saved.has(v)) drop(v);
    } finally {
      staging.destroy();
    }
  }
  let queuedBytes = 0;
  async function dispatch(
    kind: number,
    data: Uint32Array,
    aux: Uint32Array,
    passes: Pass[],
    count: number,
    arena = data.byteLength,
    inputs: Copy[] = [],
    save: Copy[] = [],
    previous: Copy[] = [],
  ) {
    const d = device!,
      pipeline = pipelines[kind]!;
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
    passes.forEach((p, i) => params.set(p, (i * stride) / 4));
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const a = alloc(0, arena, storage | GPUBufferUsage.COPY_SRC);
    const b = alloc(1, aux.byteLength, storage);
    const u = alloc(2, params.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const copies = retain ? save : [];
    const skip = copies.reduce((n, copy) => n + 4 * copy[3], 0);
    const bytes = data.byteLength - skip + (kind === 3 ? 4 : 0);
    const out = alloc(3, Math.max(bytes, 4), GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    stats.bufferBytes = pool.reduce((sum, b) => sum + b.size, 0);
    if (kind === 7) stats.sample += bytes;
    record(kind === 7 ? 8 : kind, bytes);
    // Skip host writes to ranges that will be populated by GPU copies.
    function upload(buffer: GPUBuffer, src: Uint32Array, length: number, spans: Copy[]) {
      let pos = 0;
      for (const [, , offset, n] of spans) {
        if (pos < offset) d.queue.writeBuffer(buffer, 4 * pos, src, pos, offset - pos);
        pos = offset + n;
      }
      if (pos < length) d.queue.writeBuffer(buffer, 4 * pos, src, pos, length - pos);
    }
    if (kind === 1) upload(a, data, aux[0] || data.length, inputs);
    upload(b, aux, aux.length, kind === 1 ? [] : inputs.concat(previous));
    d.queue.writeBuffer(u, 0, params);
    const encoder = d.createCommandEncoder();
    if (kind === 3) encoder.clearBuffer(a, data.byteLength, 4);
    for (const [v, start, offset, len] of inputs) {
      encoder.copyBufferToBuffer(saved.get(v)!.buffer, 4 * start, kind === 1 ? a : b, 4 * offset, 4 * len);
      stats.deviceCopies += len * 4;
    }
    if (previous.length) {
      const gather = encoder.beginComputePass(),
        shader = pipelines[6]!;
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

    for (const [i, [n]] of passes.entries()) {
      const current =
        kind === 4 && i > 0
          ? pipelines[0]!
          : kind === 8 && i > 0 && i + 1 < passes.length
            ? pipelines[1]!
            : pipeline;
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
      pass.dispatchWorkgroups(Math.ceil(n / (current === pipelines[1] ? 256 : 128)), count);
    }
    pass.end();
    for (const [v, start, offset, len] of copies) {
      if (!saved.has(v)) {
        const buffer = d.createBuffer({
          size: v.byteLength,
          usage: GPUBufferUsage.COPY_SRC | storage,
        });
        if (kind === 8 && v.length > len) d.queue.writeBuffer(buffer, len * 4, v, len, v.length - len);
        saved.set(v, { buffer, stride: kind === 3 || kind === 4 ? 4 : 1 });
        live += v.byteLength;
        stats.peakResident = Math.max(stats.peakResident, live);
      }
      encoder.copyBufferToBuffer(a, 4 * offset, saved.get(v)!.buffer, 4 * start, 4 * len);
    }
    const read = kind === 1 ? 0 : kind ? skip : data.byteLength;
    if (bytes) encoder.copyBufferToBuffer(a, read, out, 0, bytes);
    d.queue.submit([encoder.finish()]);
    // Bound queued uploads even when a long chain produces no host results.
    queuedBytes += arena + aux.byteLength;
    if (!bytes && queuedBytes < 128 * 1024 * 1024) return;
    queuedBytes = 0;
    if (!bytes) return d.queue.onSubmittedWorkDone();
    await out.mapAsync(GPUMapMode.READ, 0, bytes);
    try {
      const result = new Uint32Array(out.getMappedRange(0, bytes));
      if (kind === 3 && result.at(-1)) throw Error('zero denominator');
      data.set(kind === 3 ? result.subarray(0, -1) : result, read && kind ? read / 4 : 0);
    } finally {
      out.unmap();
    }
  }

  async function tree([log, rows, hash, dense = log, store]: TreeArgs) {
    const n = 2 ** dense,
      tile = Math.min(n, lowMemory ? 4096 : 262144);
    if (store || hash === 'poseidon252' || dense < 0 || n < threshold || 16 * tile > limit || !fits(tile))
      return;
    // Only transfer a frontier. Rebuild the small upper tree on the host
    // and open lower siblings on demand from the existing immutable columns.
    const uniform = Tree.uniform(log, dense, rows);
    const keep = Math.max(0, dense - (retain ? 6 : 3));
    for (const [l, cols] of rows.columns ?? []) if (l < keep) await download(cols);
    const passes: Pass[] = [];
    let len = dense < log ? 8 : 0;
    for (let l = dense; l >= keep; l--) {
      const width = rows.get(l)?.(0).length ?? 0;
      const size = tile / 2 ** (dense - l);
      passes.push([size, width, l === dense ? (dense < log ? 32 : 0) : 16, len]);
      len += width * size;
    }
    if (len > limit) return;
    const aux = new Uint32Array(Math.max(len, 1));
    if (dense < log) new Uint8Array(aux.buffer).set(uniform[dense + 1]!);
    const data = new Uint32Array(8 * 2 ** keep);
    const span = (data.length * tile) / n;
    for (let start = 0; start < n / tile; start++) {
      const inputs: Copy[] = [];
      for (const [i, [size, width]] of passes.entries()) {
        const p = passes[i]!,
          offset = p[3] & 0x3fffffff;
        const cols = rows.columns?.get(dense - i);
        if (cols?.some((v) => saved.has(v))) {
          if (cols.length === width) p[3] = offset | 0x40000000;
          const len = (size * width) / cols.length;
          cols.forEach((v, k) => {
            if (saved.has(v)) inputs.push([v, start * len, offset + k * len, len]);
            else aux.set(v.subarray(start * len, (start + 1) * len), offset + k * len);
          });
          continue;
        }
        const row = rows.get(dense - i);
        if (row) for (let j = 0; j < size; j++) aux.set(row(start * size + j), offset + j * width);
      }
      await dispatch(0, data.subarray(start * span, (start + 1) * span), aux, passes, 1, 64 * tile, inputs);
    }
    stats.trees++;
    const result = Tree.fromFrontier(log, keep, rows, new Uint8Array(data.buffer));
    for (let l = dense + 1; l <= log; l++) result.levels[l] = uniform[l]!;
    return result;
  }

  async function transform({ columns, from, to }: Transform): Promise<Extended | undefined> {
    const count = columns.length,
      n = to.x.length;
    const m = from?.x.length ?? 0;
    // Partition a wide trace at column boundaries, retaining the same input
    // order. A single oversized column still goes to the CPU fallback.
    const chunk = lowMemory ? 1 : Math.floor(limit / (n + m));
    if (!chunk) return;
    if (count > chunk) {
      const coefficients: Uint32Array[] = [],
        evals: Uint32Array[] = [];
      for (let i = 0; i < count; i += chunk) {
        const part = await transform({ columns: columns.slice(i, i + chunk), from, to });
        if (!part) return;
        coefficients.push(...part.coefficients);
        evals.push(...part.evals);
      }
      return { coefficients, evals };
    }
    const prefix = m * count;
    if (
      (n + m) * count > limit ||
      !fits(n / 2) ||
      m > n ||
      count > device!.limits.maxComputeWorkgroupsPerDimension ||
      columns.some((c) => (m ? c.length !== m : c.length > n))
    )
      return;

    // One submission produces both the coefficients and evaluations.
    const data = new Uint32Array((n + m) * count);
    const inputs: Copy[] = [];
    columns.forEach((col, i) => {
      if (saved.has(col)) inputs.push([col, 0, i * (m || n), col.length]);
      else data.set(col, i * (m || n));
    });
    const aux = new Uint32Array(n + m);
    aux[0] = prefix;
    let offset = 1;
    const passes: Pass[] = [];
    if (from) {
      for (const [s, t] of from.backward.entries()) {
        aux.set(t, offset);
        passes.push([m, 2 ** s, offset, s === from.log - 1 ? inv(m) : 1]);
        offset += t.length;
      }
    }
    for (let s = (from ?? to).log - 1; s >= 0; s--) {
      const t = to.forward[s]!;
      aux.set(t, offset);
      passes.push([n, 2 ** s, offset, from && s === from.log - 1 ? 0xffffffff : 0]);
      offset += t.length;
    }
    const evals = columns.map((_, i) => data.subarray(prefix + i * n, prefix + (i + 1) * n));
    const coefficients = from ? columns.map((_, i) => data.subarray(i * m, (i + 1) * m)) : [...columns];
    const saves = evals.map((v, i): Copy => [v, 0, prefix + i * n, n]);
    if (from && m >= 32768) coefficients.forEach((v, i) => saves.push([v, 0, i * m, m]));
    await dispatch(1, data, aux, passes, count, undefined, inputs, n >= 65536 ? saves : undefined);
    if (from) for (const [v] of inputs) drop(v);
    stats.transforms += from ? 2 : 1;
    return { coefficients, evals };
  }

  let busy = false,
    closed = false;
  async function schedule<T>(plan: Plan<T>, residency = false, open?: (qs: number[], max: number) => Promise<void>): Promise<T> {
    if (closed || busy) throw Error(closed ? 'prover closed' : 'prover busy');
    if (!device && required) throw Error('WebGPU device lost');
    if (!device && !open) return run(plan);
    busy = true;
    retain = residency && !lowMemory;
    try {
      let step = plan.next();
      while (!step.done) {
        const job = step.value;
        if (job.kind === 'release') {
          for (const v of job.cols) if (saved.has(v)) drop(v);
          step = plan.next(true);
          continue;
        }
        if (job.kind === 'sum') {
          const { src, dst, domain } = job,
            n = src.length;
          const active = saved.has(src) || saved.has(dst);
          if (active && (3 * n > limit || !fits(n))) {
            await download([src, dst]);
            step = plan.next(false);
            continue;
          }
          if (active) {
            const inputs: Copy[] = [],
              aux = new Uint32Array((domain ? 3 : 2) * n);
            for (const [i, v] of [src, dst].entries()) {
              if (saved.has(v)) inputs.push([v, 0, i * n, n]);
              else aux.set(v.subarray(0, n), i * n);
            }
            const passes: Pass[] = [[n, 0, 0, 0]];
            let at = 2 * n;
            if (domain)
              for (const [s, t] of domain.backward.entries()) {
                aux.set(t, at);
                passes.push([n, 2 ** s, at, s === domain.log - 1 ? inv(n) : 1]);
                at += t.length;
              }
            passes.push([n, 1, 0, 0]);
            await dispatch(8, src, aux, passes, 1, undefined, inputs, [[dst, 0, 0, n]]);
            if (saved.has(src)) drop(src);
          }
          step = plan.next(active);
          continue;
        }
        if (job.kind === 'sample') {
          const { poly, low, blocks } = job;
          const active = saved.has(poly);
          if (active) {
            const offset = 4 * low.length,
              aux = new Uint32Array(offset + poly.length);
            low.forEach((q, i) => aux.set(q, 4 * i));
            await dispatch(7, blocks, aux, [[blocks.length * 32, low.length, 0, 0]], 1, undefined, [
              [poly, 0, offset, poly.length],
            ]);
          }
          step = plan.next(active);
          continue;
        }
        if (job.kind === 'host' || job.kind === 'open') {
          if (job.kind === 'host') await download(job.cols);
          else {
            await open?.(job.qs, job.max);
            await download([...saved.keys()], job);
          }
          step = plan.next(true);
          continue;
        }
        let result;
        const size =
          job.kind === 'tree'
            ? 2 ** job.args[0]
            : job.kind === 'transform'
              ? job.args.columns.length * job.args.to.x.length
              : job.n;
        const continuing = job.kind === 'fold' && (saved.has(job.line) || saved.has(job.circle));
        if (device && (size >= threshold || continuing)) {
          const d: GPUDevice = device;
          d.pushErrorScope('validation');
          d.pushErrorScope('out-of-memory');
          try {
            try {
              if (job.kind === 'tree') result = await tree(job.args);
              else if (job.kind === 'transform') result = await transform(job.args);
              else {
                result = await compute(job, limit, lowMemory, dispatch, (v) => saved.has(v));
                if (result) stats[job.kind]++;
              }
            } finally {
              const oom = await d.popErrorScope(),
                invalid = await d.popErrorScope();
              if (oom || invalid) throw Error((oom ?? invalid)!.message);
            }
          } catch (e) {
            stats.failures++;
            device.destroy();
            device = undefined;
            if (required || saved.size) throw e;
            result = undefined;
          }
        }
        if (!result && saved.size) {
          if (job.kind === 'tree') await download([...(job.args[1].columns?.values() ?? [])].flat());
          else if (job.kind === 'transform') await download([...job.args.columns]);
          else if (job.kind === 'air' || job.kind === 'quotient') await download(job.cols);
          else if (job.kind === 'fold') await download([job.line, job.circle]);
        }
        step = plan.next(result ?? execute(job));
      }
      return step.value;
    } finally {
      for (const v of saved.keys()) drop(v);
      busy = false;
    }
  }
  return {
    stats,
    get backend() {
      return device ? 'webgpu' : 'cpu';
    },
    schedule,
    proveBatch: (...args: Parameters<typeof batchPlan>) => schedule(batchPlan(...args), true),
    async prove(air: Air, trace: readonly Uint32Array[], config: Options, fixed?: readonly Uint32Array[]) {
      const batch = await schedule(batchPlan([air], trace, config, fixed), true);
      if (batch.claimedSums.length) throw Error('use proveBatch to retain lookup claims');
      return batch.proof;
    },
    close() {
      if (busy) throw Error('prover busy');
      closed = true;
      pool.forEach((b) => b.destroy());
      device?.destroy();
    },
  };
}
