import { Tree } from './merkle';
import { usingKernels } from './kernel-runtime';
import { deviceQueue } from './gpu-queue';
import { batchPlan, type Air, type Options } from './index';
import { execute, run, type Extended, type Plan, type TreeArgs, type Transform } from './plan';
import {
  compute, grindBatches, Kernel, residentRows, sampleResident, transformPasses, transformWork,
  type Copy, type Input, type Pass,
} from './tiles';

export interface DeviceOptions {
  /** Minimum leaves or extended field elements per GPU submission. */
  threshold?: number;
  /** Cap leaves per batch and process transforms one column at a time. */
  lowMemory?: boolean;
  /** Require a working GPU, including for tests on software adapters. */
  required?: boolean;
}

export function createProver(options?: DeviceOptions) {
  return createProverWithTables(options);
}

/** Internal frontend hook. Only authenticated, immutable columns owned
 * by this worker may be registered in the supplied set. */
export async function createProverWithTables({
  threshold = 65536,
  lowMemory = false,
  required = false,
}: DeviceOptions = {}, immutable?: WeakSet<Uint32Array>) {
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw Error('invalid threshold');
  const queue = await deviceQueue(required, immutable);
  const { stats, saved, drop, limit, fits, resident, cache, download, dispatch } = queue;

  async function tree([log, rows, hash, dense = log, store]: TreeArgs) {
    const n = 2 ** dense;
    if (store || hash === 'poseidon252' || dense < 0 || n < threshold) return;
    // Only transfer a frontier. Rebuild the small upper tree on the host
    // and open lower siblings on demand from the existing immutable columns.
    const keep = Math.max(0, dense - (queue.retain ? 6 : 3));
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
      const batch = !lowMemory && n > tile && data.byteLength <= queue.device!.limits.maxBufferSize
        ? { target: data, offset: start * span } : undefined;
      await dispatch(Kernel.Tree, data.subarray(start * span, (start + 1) * span),
        aux, passes, 1, 64 * tile, inputs, [], { batch });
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
      count > queue.device!.limits.maxComputeWorkgroupsPerDimension ||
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
    const tables: Copy[] = [];
    const offset = from ? transformPasses(passes, aux, 1, from, true, undefined, cache(from, tables)) : 1;
    transformPasses(passes, aux, offset, to, false, from, cache(to, tables));
    const evals = columns.map((_, i) => data.subarray(prefix + i * n, prefix + (i + 1) * n));
    const coefficients = from ? columns.map((_, i) => data.subarray(i * m, (i + 1) * m)) : [...columns];
    const saves = evals.map((v, i): Copy => [v, 0, prefix + i * n, n]);
    if (from && m >= residentRows / 2) coefficients.forEach((v, i) => saves.push([v, 0, i * m, m]));
    await dispatch(Kernel.Transform, data, aux, passes, count, undefined, inputs,
      n >= residentRows ? saves : undefined, { twiddles: tables });
    if (from) for (const [v] of inputs) if (v && saved.has(v)) drop(v);
    stats.transforms += from ? 2 : 1;
    return { coefficients, evals };
  }

  let busy = false,
    closed = false;
  async function schedule<T>(plan: Plan<T>, residency = false, open?: (qs: number[], max: number) => Promise<void>): Promise<T> {
    if (closed || busy) throw Error(closed ? 'prover closed' : 'prover busy');
    if (!queue.device && required) throw Error('WebGPU device lost');
    if (!queue.device && !open) return run(plan);
    busy = true;
    queue.retain = residency && !lowMemory;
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
          if (active && (3 * n > limit || !fits(n) || dst.byteLength > queue.device!.limits.maxBufferSize)) {
            await download([src, dst]);
            step = plan.next(false);
            continue;
          }
          if (active) {
            const prefix = job.prefix ?? n;
            const inputs: Copy[] = [],
              aux = new Uint32Array(n + prefix + (domain ? n : 0));
            for (const [i, v] of [src, dst].entries()) {
              const count = i ? prefix : n;
              if (!count) continue;
              if (saved.has(v)) inputs.push([v, 0, i * n, count]);
              else aux.set(v.subarray(0, count), i * n);
            }
            const passes: Pass[] = [[n, 0, 0, 0]];
            if (domain) transformPasses(passes, aux, n + prefix, domain, true, undefined, cache(domain, inputs));
            if (prefix) passes.push([prefix, n, 0, 0]);
            await dispatch(Kernel.Sum, src, aux, passes, 1, undefined, inputs,
              [[dst, 0, 0, n]], { zeroTail: job.prefix !== undefined });
            if (saved.has(src)) drop(src);
          }
          step = plan.next(active);
          continue;
        }
        if (job.kind === 'sample') {
          const columns = job.columns.filter(({ poly }) => saved.has(poly));
          if (columns.length) {
            await sampleResident(job.low, columns, limit, queue.device!.limits.maxComputeWorkgroupsPerDimension, dispatch);
          }
          step = plan.next(columns.length > 0);
          continue;
        }
        if (job.kind === 'host' || job.kind === 'open') {
          if (job.kind === 'host') await download(job.cols);
          else {
            // Public page reads and device openings are independent. Keep
            // the session busy until both settle, even if one side fails.
            const result = await Promise.allSettled([
              open?.(job.qs, job.max),
              download([...saved.keys()], job),
            ]);
            for (const part of result) if (part.status === 'rejected') throw part.reason;
          }
          step = plan.next(true);
          continue;
        }
        let result;
        const size =
          job.kind === 'tree'
            ? 2 ** job.args[0]
            : job.kind === 'transform'
              ? transformWork(job.args.to.size, job.args.columns.length, usingKernels())
              : job.n;
        // Small FRI layers depend on the previous root. With SIMD, one
        // download beats another round trip for each remaining layer.
        // A lower explicit threshold can still force the device path.
        const continuing = job.kind === 'fold' && (!usingKernels() || job.n >= 16384) &&
          (saved.has(job.line) || saved.has(job.circle));
        if (queue.device && (size >= threshold || continuing)) {
          queue.begin();
          try {
            if (job.kind === 'tree') result = await tree(job.args);
            else if (job.kind === 'transform') result = await transform(job.args);
            else if (job.kind === 'grind') {
              // Amortize host synchronization on long searches. Each
              // combined batch still chooses the first nonce in order.
              const n = job.bits >= 24 && fits(2 ** 22) ? 2 ** 22 : job.n;
              result = fits(n) && limit >= 8 && (await grindBatches(job, dispatch, 2 ** 32, n));
            } else {
              result = await compute(job, limit, lowMemory, dispatch, resident);
              if (result) stats[job.kind]++;
            }
            if (!saved.size || !result) await queue.flush();
          } catch (e) {
            // Drain both scopes on a synchronous encoding failure. Device
            // results may already back future jobs, so fail a live proof.
            await queue.abort();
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
      try {
        await queue.flush();
      } finally {
        busy = false;
      }
    }
  }
  return {
    stats,
    get backend() {
      return queue.device ? 'webgpu' : 'cpu';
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
      queue.close();
    },
  };
}
