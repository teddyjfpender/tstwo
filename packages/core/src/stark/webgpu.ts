/// <reference types="@webgpu/types" />
import { inv } from './math';
import { Tree } from './merkle';
import { batchPlan, type Air, type Options } from './index';
import { execute, run, type Extended, type Plan, type TreeArgs, type Transform } from './plan';
import { compute, type Pass } from './tiles';
import {
  transformShader,
  treeShader,
  airShader,
  quotientShader,
  foldShader,
  scanShader,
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
    readByStage: [0, 0, 0, 0, 0, 0],
  };
  try {
    const gpu = (globalThis.navigator as { gpu?: GPU } | undefined)?.gpu;
    const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw Error('WebGPU unavailable');
    // Software WebGPU can be considerably slower than the existing SIMD path.
    const info = adapter.info;
    if (
      !required &&
      (info?.isFallbackAdapter || /swiftshader|llvmpipe/i.test(info?.architecture ?? ''))
    )
      throw Error('software adapter');
    device = await adapter.requestDevice();
    const d = device;
    pipelines = await Promise.all(
      [treeShader, transformShader, airShader, quotientShader, foldShader, scanShader].map((code) =>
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
  const fits = (n: number) =>
    Math.ceil(n / 128) <= (device?.limits.maxComputeWorkgroupsPerDimension ?? 0);
  async function dispatch(
    kind: number,
    data: Uint32Array,
    aux: Uint32Array,
    passes: Pass[],
    count: number,
    arena = data.byteLength,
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
    const params = new Uint32Array((stride / 4) * passes.length);
    passes.forEach((p, i) => params.set(p, (i * stride) / 4));
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const a = alloc(0, arena, storage | GPUBufferUsage.COPY_SRC);
    const b = alloc(1, aux.byteLength, storage);
    const u = alloc(2, params.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const out = alloc(3, data.byteLength, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    stats.bufferBytes = pool.reduce((sum, b) => sum + b.size, 0);
    stats.readBytes += data.byteLength;
    stats.readByStage[kind] = stats.readByStage[kind]! + data.byteLength;
    if (kind === 1) d.queue.writeBuffer(a, 0, data, 0, aux[0] || data.length);
    d.queue.writeBuffer(b, 0, aux);
    d.queue.writeBuffer(u, 0, params);
    const encoder = d.createCommandEncoder();
    const pass = encoder.beginComputePass();

    for (const [i, [n]] of passes.entries()) {
      const current = kind === 4 && i > 0 ? pipelines[0]! : pipeline;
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
      pass.dispatchWorkgroups(Math.ceil(n / (kind === 1 ? 256 : 128)), count);
    }
    pass.end();
    encoder.copyBufferToBuffer(a, kind ? 0 : data.byteLength, out, 0, data.byteLength);
    d.queue.submit([encoder.finish()]);
    await out.mapAsync(GPUMapMode.READ, 0, data.byteLength);
    try {
      data.set(new Uint32Array(out.getMappedRange(0, data.byteLength)));
    } finally {
      out.unmap();
    }
  }

  async function tree([log, rows, hash, dense = log, store]: TreeArgs) {
    const n = 2 ** log,
      tile = Math.min(n, lowMemory ? 4096 : 262144);
    if (
      store ||
      hash === 'poseidon252' ||
      dense < log ||
      n < threshold ||
      16 * tile > limit ||
      !fits(tile)
    )
      return;
    // Only transfer a frontier. Rebuild the small upper tree on the host
    // and open lower siblings on demand from the existing immutable columns.
    const keep = Math.max(0, log - 3);
    const passes: Pass[] = [];
    let len = 0;
    for (let l = log; l >= keep; l--) {
      const width = rows.get(l)?.(0).length ?? 0;
      const size = tile / 2 ** (log - l);
      passes.push([size, width, l === log ? 0 : 16, len]);
      len += width * size;
    }
    if (len > limit) return;
    const aux = new Uint32Array(Math.max(len, 1));
    const data = new Uint32Array(8 * 2 ** keep);
    const span = (data.length * tile) / n;
    for (let start = 0; start < n / tile; start++) {
      for (const [i, [size, width, , offset]] of passes.entries()) {
        const row = rows.get(log - i);
        if (row) for (let j = 0; j < size; j++) aux.set(row(start * size + j), offset + j * width);
      }
      await dispatch(0, data.subarray(start * span, (start + 1) * span), aux, passes, 1, 64 * tile);
    }
    stats.trees++;
    return Tree.fromFrontier(log, keep, rows, new Uint8Array(data.buffer));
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

    // One arena, one queue submission and one readback for both transforms.
    // All subsequent CPU steps need the coefficients as well as the LDE.
    const data = new Uint32Array((n + m) * count);
    columns.forEach((col, i) => data.set(col, i * (m || n)));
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
    await dispatch(1, data, aux, passes, count);
    stats.transforms += from ? 2 : 1;
    const coefficients = from
      ? columns.map((_, i) => data.subarray(i * m, (i + 1) * m))
      : [...columns];
    const evals = columns.map((_, i) => data.subarray(prefix + i * n, prefix + (i + 1) * n));
    return { coefficients, evals };
  }

  let busy = false,
    closed = false;
  async function schedule<T>(plan: Plan<T>): Promise<T> {
    if (closed || busy) throw Error(closed ? 'prover closed' : 'prover busy');
    if (!device && required) throw Error('WebGPU device lost');
    if (!device) return run(plan);
    busy = true;
    try {
      let step = plan.next();
      while (!step.done) {
        const job = step.value;
        let result;
        const size =
          job.kind === 'tree'
            ? 2 ** job.args[0]
            : job.kind === 'transform'
              ? job.args.columns.length * job.args.to.x.length
              : job.n;
        if (device && size >= threshold) {
          const d: GPUDevice = device;
          d.pushErrorScope('validation');
          d.pushErrorScope('out-of-memory');
          try {
            try {
              if (job.kind === 'tree') result = await tree(job.args);
              else if (job.kind === 'transform') result = await transform(job.args);
              else {
                result = await compute(job, limit, lowMemory, dispatch);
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
            if (required) throw e;
            result = undefined;
          }
        }
        step = plan.next(result ?? execute(job));
      }
      return step.value;
    } finally {
      busy = false;
    }
  }
  return {
    stats,
    get backend() {
      return device ? 'webgpu' : 'cpu';
    },
    schedule,
    proveBatch: (...args: Parameters<typeof batchPlan>) => schedule(batchPlan(...args)),
    async prove(
      air: Air,
      trace: readonly Uint32Array[],
      config: Options,
      fixed?: readonly Uint32Array[],
    ) {
      const batch = await schedule(batchPlan([air], trace, config, fixed));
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
