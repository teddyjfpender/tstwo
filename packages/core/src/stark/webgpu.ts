/// <reference types="@webgpu/types" />
import { Tree } from './merkle';
import { batchPlan, type Air, type Options } from './index';
import { execute, run, type Extended, type Plan, type TreeArgs, type Transform } from './plan';
import {
  compute, fftTileLog, grindBatches, Kernel, readbackBatches, residentCopies, sampleResident,
  transformPasses, type Copy, type Pass,
} from './tiles';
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
  localTransformShader,
  scatterShader,
  grindShader,
  constraintsShader,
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
    readByStage: Array<number>(10).fill(0),
    sample: 0,
    sampleBatches: 0,
    grind: 0,
    peakResident: 0,
    deviceCopies: 0,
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
      } finally {
        staging.destroy();
      }
    }
    // A single source can contribute to more than one batch of openings.
    for (const v of cols) if (saved.has(v)) drop(v);
  }
  let queuedBytes = 0;
  // A null source clears a sparse column instead of copying a resident one.
  type Input = Copy | [null, 0, number, number];
  async function dispatch(
    kind: Kernel,
    data: Uint32Array,
    aux: Uint32Array,
    passes: Pass[],
    count: number,
    arena = data.byteLength,
    inputs: Input[] = [],
    save: Copy[] = [],
    previous: Copy[] = [],
  ) {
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
    const auxBytes = kind !== Kernel.Transform ? inputs.reduce((size, [, , offset, n]) =>
      Math.max(size, 4 * (offset + n)), aux.byteLength) : aux.byteLength;
    const b = alloc(1, auxBytes, storage);
    const u = alloc(2, params.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const copies = retain ? residentCopies(save, d.limits.maxBufferSize) : [];
    const skip = copies.reduce((n, copy) => n + 4 * copy[3], 0);
    const bytes = data.byteLength - skip + (kind === Kernel.Quotient ? 4 : 0);
    const out = alloc(3, Math.max(bytes, 4), GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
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
    upload(b, aux, aux.length, kind === Kernel.Transform ? [] : inputs.concat(previous));
    write(u, params, 0, params.length);
    const encoder = d.createCommandEncoder();
    if (kind === Kernel.Quotient) encoder.clearBuffer(a, data.byteLength, 4);
    if (kind === Kernel.Grind) encoder.clearBuffer(a, 0, 4);
    for (const [v, start, offset, len] of inputs) {
      if (!v) {
        encoder.clearBuffer(a, 4 * offset, 4 * len);
        continue;
      }
      const dest = kind === Kernel.Transform ? a : b;
      encoder.copyBufferToBuffer(saved.get(v)!.buffer, 4 * start, dest, 4 * offset, 4 * len);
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
      const points = stage === Kernel.LocalTransform ? 2 ** fftTileLog : stage === Kernel.Transform ? 256 : 128;
      pass.dispatchWorkgroups(Math.ceil(n / points), stage === Kernel.Scatter ? 1 : count);
    }
    pass.end();
    for (const [v, start, offset, len] of copies) {
      if (!saved.has(v)) {
        const buffer = d.createBuffer({
          size: v.byteLength,
          usage: GPUBufferUsage.COPY_SRC | storage,
        });
        if (kind === Kernel.Sum) write(buffer, v, len, v.length);
        saved.set(v, { buffer, stride: kind === Kernel.Quotient || kind === Kernel.Fold ? 4 : 1 });
        live += v.byteLength;
        stats.peakResident = Math.max(stats.peakResident, live);
      }
      encoder.copyBufferToBuffer(a, 4 * offset, saved.get(v)!.buffer, 4 * start, 4 * len);
    }
    const read = kind === Kernel.Transform ? 0 : kind === Kernel.Tree ? data.byteLength : skip;
    if (bytes) encoder.copyBufferToBuffer(a, read, out, 0, bytes);
    d.queue.submit([encoder.finish()]);
    // Bound queued uploads even when a long chain produces no host results.
    if (!bytes && queuedBytes < 128 * 1024 * 1024) return;
    queuedBytes = 0;
    if (!bytes) return d.queue.onSubmittedWorkDone();
    await out.mapAsync(GPUMapMode.READ, 0, bytes);
    try {
      const result = new Uint32Array(out.getMappedRange(0, bytes));
      if (kind === Kernel.Quotient && result.at(-1)) throw Error('zero denominator');
      data.set(kind === Kernel.Quotient ? result.subarray(0, -1) : result, kind === Kernel.Tree ? 0 : read / 4);
    } finally {
      out.unmap();
    }
  }

  async function tree([log, rows, hash, dense = log, store]: TreeArgs) {
    const n = 2 ** dense;
    if (store || hash === 'poseidon252' || dense < 0 || n < threshold) return;
    // Only transfer a frontier. Rebuild the small upper tree on the host
    // and open lower siblings on demand from the existing immutable columns.
    const keep = Math.max(0, dense - (retain ? 6 : 3));
    const widths = Array.from({ length: dense - keep + 1 }, (_, i) => rows.get(dense - i)?.(0).length ?? 0);
    const words = widths.reduce((sum, width, i) => sum + width / 2 ** i, 0);
    const header = dense < log ? 8 : 0;
    let tile = Math.min(n, lowMemory ? 4096 : 1048576);
    while (16 * tile > limit || words * tile + header > limit || !fits(tile)) {
      if (tile <= 4096) return;
      tile /= 2;
    }
    const uniform = Tree.uniform(log, dense, rows);
    for (const [l, cols] of rows.columns ?? []) if (l < keep) await download(cols);
    const passes: Pass[] = [];
    let len = header, host = header;
    for (const [i, width] of widths.entries()) {
      const size = tile / 2 ** i;
      passes.push([size, width, i ? 16 : (dense < log ? 32 : 0), len]);
      const cols = rows.columns?.get(dense - i);
      len += width * size;
      if (width && (!cols?.length || cols.some(v => !saved.has(v)))) host = len;
    }
    const aux = new Uint32Array(len ? host : 1);
    if (dense < log) new Uint8Array(aux.buffer).set(uniform[dense + 1]!);
    const data = new Uint32Array(8 * 2 ** keep);
    const span = (data.length * tile) / n;
    for (let start = 0; start < n / tile; start++) {
      const inputs: Copy[] = [];
      for (const [i, [size, width]] of passes.entries()) {
        const p = passes[i]!,
          offset = p[3] & 0x3fffffff;
        const cols = rows.columns?.get(dense - i);
        if (cols?.length) {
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
      await dispatch(Kernel.Tree, data.subarray(start * span, (start + 1) * span), aux, passes, 1, 64 * tile, inputs);
    }
    stats.trees++;
    const result = Tree.fromFrontier(log, keep, rows, new Uint8Array(data.buffer));
    for (let l = dense + 1; l <= log; l++) result.levels[l] = uniform[l]!;
    return result;
  }

  async function transform({ columns, from, to, sparse }: Transform): Promise<Extended | undefined> {
    const count = columns.length,
      n = to.size;
    const m = from?.size ?? 0;
    // Partition a wide trace at column boundaries, retaining the same input
    // order. A single oversized column still goes to the CPU fallback.
    const chunk = lowMemory ? 1 : Math.floor(limit / (n + m));
    if (!chunk) return;
    if (count > chunk) {
      const coefficients: Uint32Array[] = [],
        evals: Uint32Array[] = [];
      for (let i = 0; i < count; i += chunk) {
        const part = await transform({ columns: columns.slice(i, i + chunk), from, to, sparse });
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
    // Pack all sparse rows after the twiddles. Fallback to a dense upload
    // when the extra pairs would exceed the adapter's storage binding.
    const pairs = sparse && from
      ? columns.reduce((n, col) => n + (sparse.get(col)?.length ?? 0), 0) : 0;
    const scatter = from && n + m + 2 * pairs <= limit && fits(pairs) ? sparse : undefined;
    const inputs: Input[] = [];
    const aux = new Uint32Array(n + m + (scatter ? 2 * pairs : 0));
    let at = n + m;
    columns.forEach((col, i) => {
      const rows = scatter?.get(col);
      if (saved.has(col)) inputs.push([col, 0, i * (m || n), col.length]);
      else if (rows) {
        inputs.push([null, 0, i * m, m]);
        for (const row of rows) {
          aux[at++] = i * m + row;
          aux[at++] = col[row]!;
        }
      } else data.set(col, i * (m || n));
      if (!from && col.length < n) inputs.push([null, 0, i * n + col.length, n - col.length]);
    });
    aux[0] = prefix;
    const passes: Pass[] = [];
    if (at > n + m) passes.push([(at - n - m) / 2, n + m, 0, 0, Kernel.Scatter]);
    const offset = from ? transformPasses(passes, aux, 1, from, true) : 1;
    transformPasses(passes, aux, offset, to, false, from);
    const evals = columns.map((_, i) => data.subarray(prefix + i * n, prefix + (i + 1) * n));
    const coefficients = from ? columns.map((_, i) => data.subarray(i * m, (i + 1) * m)) : [...columns];
    const saves = evals.map((v, i): Copy => [v, 0, prefix + i * n, n]);
    if (from && m >= 32768) coefficients.forEach((v, i) => saves.push([v, 0, i * m, m]));
    await dispatch(Kernel.Transform, data, aux, passes, count, undefined, inputs, n >= 65536 ? saves : undefined);
    if (from) for (const [v] of inputs) if (v && saved.has(v)) drop(v);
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
          // Sum writes directly into dst. When that whole destination
          // cannot stay on device, add the coefficient prefix on the host.
          if (active && (3 * n > limit || !fits(n) || dst.byteLength > device!.limits.maxBufferSize)) {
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
            if (domain) transformPasses(passes, aux, 2 * n, domain, true);
            passes.push([n, 1, 0, 0]);
            await dispatch(Kernel.Sum, src, aux, passes, 1, undefined, inputs, [[dst, 0, 0, n]]);
            if (saved.has(src)) drop(src);
          }
          step = plan.next(active);
          continue;
        }
        if (job.kind === 'sample') {
          const columns = job.columns.filter(({ poly }) => saved.has(poly));
          if (columns.length)
            await sampleResident(job.low, columns, limit, device!.limits.maxComputeWorkgroupsPerDimension, dispatch);
          step = plan.next(columns.length > 0);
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
              ? job.args.columns.length * job.args.to.size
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
              else if (job.kind === 'grind')
                result = fits(job.n) && limit >= 8 && (await grindBatches(job, dispatch));
              else {
                result = await compute(job, limit, lowMemory, dispatch, (v) => saved.has(v));
                if (result) stats[job.kind]++;
              }
            } finally {
              const [oom, invalid] = await Promise.all([d.popErrorScope(), d.popErrorScope()]);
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
