/// <reference types="@webgpu/types" />
import { inv } from './math';
import { Tree } from './merkle';
import { batchPlan, type Air, type Options } from './index';
import { execute, run, type Plan, type TreeArgs, type Transform } from './plan';
import { transformShader, treeShader } from './shaders';

type Pass = [number, number, number, number];
export interface DeviceOptions {
  /** Minimum leaves or extended field elements per GPU submission. */
  threshold?: number;
  /** Require a working GPU, including for tests on software adapters. */
  required?: boolean;
}

export async function createProver({ threshold = 65536, required = false }: DeviceOptions = {}) {
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw Error('invalid threshold');
  let device: GPUDevice | undefined;
  let pipelines: GPUComputePipeline[] = [];
  const stats = { trees: 0, transforms: 0, failures: 0 };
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
    pipelines = await Promise.all([treeShader, transformShader].map(code =>
      d.createComputePipelineAsync({ layout: 'auto', compute: {
        module: d.createShaderModule({ code }), entryPoint: 'main',
      } })));
  } catch (e) {
    device?.destroy();
    device = undefined;
    if (required) throw e;
  }

  const pool: GPUBuffer[] = [];
  const limit = device ? Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) / 4 : 0;
  const fits = (n: number) => Math.ceil(n / 128) <= (device?.limits.maxComputeWorkgroupsPerDimension ?? 0);
  async function dispatch(kind: number, data: Uint32Array, aux: Uint32Array, passes: Pass[], count: number) {
    const d = device!, pipeline = pipelines[kind]!;
    const alloc = (slot: number, size: number, usage: number) => {
      let buffer = pool[slot];
      if (!buffer || buffer.size < size) {
        buffer?.destroy();
        buffer = pool[slot] = d.createBuffer({ size, usage });
      }
      return buffer;
    };
    const stride = Math.max(16, d.limits.minUniformBufferOffsetAlignment);
    const params = new Uint32Array(stride / 4 * passes.length);
    passes.forEach((p, i) => params.set(p, i * stride / 4));
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const a = alloc(0, data.byteLength, storage | GPUBufferUsage.COPY_SRC);
    const b = alloc(1, aux.byteLength, storage);
    const u = alloc(2, params.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const out = alloc(3, data.byteLength, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    if (kind) d.queue.writeBuffer(a, 0, data, 0, aux[0] || data.length);
    d.queue.writeBuffer(b, 0, aux);
    d.queue.writeBuffer(u, 0, params);
    const encoder = d.createCommandEncoder();
    for (const [i, [n]] of passes.entries()) {
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, d.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: a } },
        { binding: 1, resource: { buffer: b } },
        { binding: 2, resource: { buffer: u, offset: i * stride, size: 16 } },
      ] }));
      pass.dispatchWorkgroups(Math.ceil(n / (kind ? 256 : 128)), count);
      pass.end();
    }
    encoder.copyBufferToBuffer(a, 0, out, 0, data.byteLength);
    d.queue.submit([encoder.finish()]);
    await out.mapAsync(GPUMapMode.READ, 0, data.byteLength);
    try { data.set(new Uint32Array(out.getMappedRange(0, data.byteLength))); }
    finally { out.unmap(); }
  }

  async function tree([log, rows, hash, dense = log, store]: TreeArgs) {
    const n = 2 ** log;
    if (store || hash === 'poseidon252' || dense < log || n < threshold || 16*n > limit || !fits(n)) return;
    const passes: Pass[] = [];
    let len = 0;
    for (let l = log; l >= 0; l--) {
      const width = rows.get(l)?.(0).length ?? 0;
      passes.push([2 ** l, width, l === log ? 0 : 16, len]);
      len += width * 2 ** l;
    }
    if (len > limit) return;
    const aux = new Uint32Array(Math.max(len, 1));
    for (const [size, width,, offset] of passes) {
      const row = rows.get(Math.log2(size));
      if (row) for (let j = 0; j < size; j++) aux.set(row(j), offset + j * width);
    }
    const data = new Uint32Array(16*n);
    await dispatch(0, data, aux, passes, 1);
    stats.trees++;
    // Copy levels so proof roots cannot retain or expose the pooled arena.
    return Tree.fromLevels(Array.from({ length: log + 1 }, (_, l) =>
      new Uint8Array(data.buffer, 32 * 2 ** l, 32 * 2 ** l).slice()));
  }

  async function transform({ columns, from, to }: Transform) {
    const count = columns.length, n = to.x.length;
    const m = from?.x.length ?? 0;
    const prefix = m * count;
    if ((n + m) * count > limit || !fits(n/2) || m > n ||
        count > device!.limits.maxComputeWorkgroupsPerDimension ||
        columns.some(c => m ? c.length !== m : c.length > n)) return;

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
    const coefficients = from ? columns.map((_, i) => data.subarray(i*m, (i+1)*m)) : [...columns];
    const evals = columns.map((_, i) => data.subarray(prefix + i*n, prefix + (i+1)*n));
    return { coefficients, evals };
  }

  let busy = false, closed = false;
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
        const size = Array.isArray(job) ? 2 ** job[0] : job.columns.length * job.to.x.length;
        if (device && size >= threshold) {
          const d: GPUDevice = device;
          d.pushErrorScope('validation');
          d.pushErrorScope('out-of-memory');
          try {
            try { result = await (Array.isArray(job) ? tree(job) : transform(job)); }
            finally {
              const oom = await d.popErrorScope(), invalid = await d.popErrorScope();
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
    } finally { busy = false; }
  }
  return {
    stats,
    get backend() { return device ? 'webgpu' : 'cpu'; },
    schedule,
    proveBatch: (...args: Parameters<typeof batchPlan>) => schedule(batchPlan(...args)),
    async prove(air: Air, trace: readonly Uint32Array[], config: Options, fixed?: readonly Uint32Array[]) {
      const batch = await schedule(batchPlan([air], trace, config, fixed));
      if (batch.claimedSums.length) throw Error('use proveBatch to retain lookup claims');
      return batch.proof;
    },
    close() {
      if (busy) throw Error('prover busy');
      closed = true;
      pool.forEach(b => b.destroy());
      device?.destroy();
    },
  };
}
