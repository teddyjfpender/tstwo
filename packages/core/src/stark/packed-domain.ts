import { powMinusTwo } from '../fields/m31';
import { active, base, maxBytes, pool, scratch } from './kernel-runtime';
import type { Transform } from './plan';

// Group twiddles by FFT stage in one backing buffer. The worker only
// needs a seed point and the same generator pairs used by the scalar path.
export function packedTwiddles(
  log: number, rotations: [number, number][], point: (log: number, index: number) => [number, number],
) {
  const n = 2 ** log;
  if (!active?.domainRange || log < 12 || 4 * (n + 80) > maxBytes) return;
  const lanes = n >= 65536 ? pool : undefined;
  const count = lanes?.count ?? 1, memory = scratch(4 * (n + 80));
  const header = new Uint32Array(memory, base, 80);
  // 32 rotations followed by at most eight starting points.
  for (let k = 3; k < log; k++) header.set(rotations[k]!, 2 * k);
  for (let i = 0; i < count; i++) header.set(point(log, i * n / count), 64 + 2 * i);
  const ptr = base + header.byteLength, seeds = base + 64 * 4;
  if (lanes) lanes.dispatch('domainRange', n, n, ptr, base, seeds);
  else active.domainRange(0, n, n, ptr, base, seeds);
  const words = new Uint32Array(memory, ptr, n - 1).slice();
  const twiddles: Uint32Array[] = [];
  for (let len = n >>> 1; len; len >>>= 1) {
    twiddles.push(words.subarray(n - 2 * len, n - len));
  }
  return twiddles;
}

// Four independent SIMD vectors per worker. A zero in any stream
// makes the first output of that worker zero, which is never a valid inverse.
export function fastBatchInverse(values: Uint32Array) {
  const n = values.length;
  if (!active?.inverseRange || n < 1024 || n % 4 || 8 * n > maxBytes) return;
  const lanes = pool && n >= 65536 && !(n % (4 * pool.count)) ? pool : undefined;
  const memory = scratch(8 * n);
  const dst = base + 4 * n, result = new Uint32Array(memory, dst, n);
  new Uint32Array(memory, base, n).set(values);
  if (lanes) lanes.dispatch('inverseRange', n, base, dst);
  else active.inverseRange(0, n, base, dst);
  const stride = n / (lanes?.count ?? 1);
  for (let i = 0; i < n; i += stride)
    if (!result[i]) throw Error('0 has no inverse');
  return result.slice();
}
export function fastTransform(
  input: Uint32Array,
  n: number,
  tables: Uint32Array[],
  inverse: boolean,
  normalizer: number,
) {
  if (!active || n < 128 || n * 8 > 2 * maxBytes) return;
  const buf = scratch(n * 8);
  const data = new Uint32Array(buf, base, n);
  data.set(input);
  if (!input.length || input.length & (input.length - 1)) return;
  const tw = base + 4 * n;
  copyTables(new Uint32Array(buf, tw, n), tables);
  transform(data, input.length, tw, inverse, normalizer);
  return data.slice();
}
function copyTables(tw: Uint32Array, tables: Uint32Array[]) {
  let i = 0;
  for (const t of tables) {
    tw.set(t, i);
    i += t.length;
  }
}
function transform(data: Uint32Array, used: number, tw: number, inverse: boolean, normalizer: number) {
  const n = data.length;
  const args = [base, tw, n, Number(inverse), normalizer] as const;
  if (pool && n >= 65536 && used >= n / pool.count) {
    const split = n / pool.count;
    const top = () => {
      // Across subtrees a lane owns the same offsets in every subtree.
      if (active!.mergeRange && n >= 262144)
        pool!.dispatch('mergeRange', split, base, tw, n, Number(inverse), split, used);
      else {
        if (!inverse) for (let j = used; j < n; j *= 2) data.copyWithin(j, 0, j);
        active!.transformRange(0, n, ...args, split, used);
      }
    };
    if (!inverse) top();
    pool.dispatch('transformRange', n, ...args, 1, split);
    if (inverse) top();
  } else active!.transform(...args, used);
}
// Reuse both twiddle tables across one extension job. Each forward
// transform consumes the inverse output still resident in scratch.
export function extendColumns({ columns, from, to, sparse }: Transform) {
  const m = from?.size, n = to.size;
  if (!active || !m || m < 65536 || n !== 2 * m || columns.length < 4 ||
      4 * (2 * n + m) > maxBytes || columns.some(v => v.length !== m)) return;
  // A borrowed tower can lazily invert a larger stage in the same arena.
  // Finish it first, since growing WASM memory detaches earlier views.
  const inverses = from.backward;
  const buf = scratch(4 * (2 * n + m));
  const data = new Uint32Array(buf, base, n), half = data.subarray(0, m);
  const backward = base + 4 * n, forward = backward + 4 * m;
  copyTables(new Uint32Array(buf, backward, m), inverses);
  copyTables(new Uint32Array(buf, forward, n), to.forward);
  const coefficients: Uint32Array[] = [], evals: Uint32Array[] = [];
  const normalizer = powMinusTwo(m);
  for (const v of columns) {
    const indices = sparse?.get(v);
    let first: number = indices ? (indices[0] ?? m) : 0;
    if (!indices) while (first < m && !v[first]) first++;
    if (first === m) {
      coefficients.push(new Uint32Array(m));
      evals.push(new Uint32Array(n));
      continue;
    }
    if (indices) {
      half.fill(0);
      for (const row of indices) half[row] = v[row]!;
    } else half.set(v);
    transform(half, m, backward, true, normalizer);
    coefficients.push(half.slice());
    transform(data, m, forward, false, 1);
    evals.push(data.slice());
  }
  return { coefficients, evals };
}
