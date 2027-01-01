import { active, base, maxBytes, pool, scratch } from './kernel-runtime';
import { P } from '../fields/m31';
import type { Program } from './air';
import type { Q } from './math';

export { enableParallelKernels, enableProverKernels, disableProverKernels, usingKernels } from './kernel-runtime';
export { hashPacked, setHashBatch, columnLeaves, fastLevel } from './packed-merkle';

export { extendColumns, fastBatchInverse } from './packed-domain';

function put(a: Uint32Array, i: number, q: Q) {
  a[i] = q[0];
  a[i + 1] = q[1];
  a[i + 2] = q[2];
  a[i + 3] = q[3];
}
function result(a: Uint32Array, i: number, n: number) {
  const values = new Array<Q>(n);
  for (let j = 0; j < n; j++, i += 4) values[j] = [a[i]!, a[i + 1]!, a[i + 2]!, a[i + 3]!];
  return values;
}
export function fastFold(
  line: Uint32Array,
  circle: Uint32Array | undefined,
  x: Uint32Array | undefined,
  y: Uint32Array | undefined,
  alpha: Q,
  alpha2: Q,
  destination?: Uint32Array,
) {
  const n = x?.length ?? y!.length;
  const size = (40 + 22 * n) * 4;
  if (!active || n < 64 || size > maxBytes) return;
  const a = new Uint32Array(scratch(size), base, size / 4);
  put(a, 0, alpha);
  put(a, 4, alpha2);
  const l = 40,
    c = l + n * 8,
    px = c + n * 8,
    py = px + n,
    out = py + n;
  if (x) {
    a.set(x, px);
    a.set(line, l);
  }
  // A present, zero circle still multiplies the incoming line by alpha^2.
  // Use zero scratch limbs for the circle and y reciprocals in that case.
  if (circle && !circle.length) {
    a.fill(0, c, px);
    a.fill(0, py, out);
  } else if (y && circle) {
    a.set(y, py);
    a.set(circle, c);
  }
  const args = [
    n,
    base,
    x ? base + 4 * l : 0,
    circle ? base + 4 * c : 0,
    base + 4 * px,
    base + 4 * py,
    base + 4 * out,
  ] as const;
  if (pool && n >= 16384 && n % (4 * pool.count) === 0) pool.dispatch('foldRange', n, ...args);
  else active.foldLayer(...args);
  const folded = destination ?? new Uint32Array(n * 4);
  folded.set(a.subarray(out, out + n * 4));
  return folded;
}
export function canPackQuotient(n: number, width: number) {
  return active?.appendGroup && n >= 128 && 4 * (16 + 4 * width + n * (10 + width)) <= maxBytes;
}
export function fastQuotient(
  x: Q,
  y: Q,
  slope: Q,
  intercept: Q,
  weights: Q[],
  cols: number[],
  xs: Uint32Array,
  ys: Uint32Array,
  row: (i: number) => ArrayLike<number>,
  destination?: Uint32Array,
  power?: Q,
  sources?: Uint32Array[],
): Q[] | undefined {
  if (!active || xs.length < 128) return;
  const n = xs.length,
    w = weights.length,
    px = 16 + 4 * w,
    py = px + n,
    rows = py + n;
  const spare = maxBytes / 4 - (rows + n * w + 8 * n);
  if (spare < 0) {
    const half = n >>> 1;
    if (half < 128) return;
    const a = fastQuotient(
      x,
      y,
      slope,
      intercept,
      weights,
      cols,
      xs.subarray(0, half),
      ys.subarray(0, half),
      row,
    );
    const b = fastQuotient(
      x,
      y,
      slope,
      intercept,
      weights,
      cols,
      xs.subarray(half),
      ys.subarray(half),
      (i) => row(i + half),
    );
    return a && b ? a.concat(b) : undefined;
  }
  // Stagger wide source columns by a cache line where the arena permits.
  // Reserve the last four words for the previous group's multiplier.
  const packed = sources && !(n % 4) && spare >= 4 ? active.packedQuotientRange : undefined;
  const stride = packed && w >= 16 && spare >= 16 * w + 4 ? n + 16 : n;
  const temp = rows + stride * w, out = temp + 4 * n, end = out + 4 * n;
  const words = end + (packed ? 4 : 0);
  const a = new Uint32Array(scratch(4 * words), base, words);
  put(a, 0, x);
  put(a, 4, y);
  put(a, 8, slope);
  put(a, 12, intercept);
  for (let i = 0; i < w; i++) put(a, 16 + 4 * i, weights[i]!);
  a.set(xs, px);
  a.set(ys, py);
  if (sources) for (let j = 0; j < w; j++) a.set(sources[cols[j]!]!, rows + j * stride);
  else
    for (let i = 0; i < n; i++) {
      const r = row(i);
      for (let j = 0; j < w; j++) a[rows + i * w + j] = r[cols[j]!]!;
    }
  let multiplier = 0;
  if (packed && power && destination) {
    put(a, end, power);
    multiplier = base + 4 * end;
    a.set(destination, out);
  }
  const args = [
    stride,
    w,
    base,
    base + 4 * px,
    base + 4 * py,
    base + 4 * rows,
    base + 4 * temp,
    base + 4 * out,
    packed ? multiplier : Number(!!sources),
  ] as const;
  // Older modules only report a failed inversion via the return code.
  // Keep those calls local so a zero denominator cannot retire the pool.
  if (pool && active.packedQuotientRange && n >= 16384 && n % (4 * pool.count) === 0) {
    pool.dispatch(packed ? 'packedQuotientRange' : 'quotientRange', n, ...args, 1);
    for (let i = 0; i < n; i += n / pool.count)
      if (a[out + 4 * i] === P) throw new Error('zero denominator');
  } else if (!(packed ? packed(0, n, ...args, 0) : active.quotient(...args)))
    throw new Error('zero denominator');
  if (destination) {
    if (power && !packed) {
      put(a, 0, power);
      a.set(destination, temp);
      active.appendGroup(n, base + 4 * temp, base + 4 * out, base);
    }
    destination.set(a.subarray(out, out + 4 * n));
    return [];
  }
  return result(a, out, n);
}

// Small unshifted polynomial AIRs can use a whole column per register.
// Also supports earlier kernel bundles without the tiled AIR evaluator.
export function fastComposition(
  p: Program,
  inputs: Uint32Array[],
  weights: Q[],
  start: number,
  cols: Uint32Array[],
  reciprocal: (i: number) => number,
) {
  const n = 2 ** p.comp,
    block = 2 ** p.log,
    bytes = 4 * n * (p.ops.length + 4);
  if (
    !active ||
    n < 128 ||
    bytes > maxBytes ||
    p.relations.length ||
    p.offsets.some((ms) => ms.some(Boolean))
  )
    return false;
  const mem = new Uint32Array(scratch(bytes), base, bytes / 4);
  const ptr = (i: number) => base + 4 * n * i;
  const out = p.ops.length * n;
  mem.fill(0, out);
  for (let i = 0; i < p.ops.length; i++) {
    const [op, a, b] = p.ops[i]!;
    if (op === 'input') mem.set(inputs[a]!, i * n);
    else if (op === 'const') active.column(0, ptr(i), a, 0, n);
    else active.column(op === 'add' ? 1 : op === 'sub' ? 2 : 3, ptr(i), ptr(a), ptr(b), n);
  }
  const dest = ptr(p.ops.length);
  for (let i = 0; i < p.constraints.length; i++) {
    const [a, b, c, d] = weights[start + i]!;
    active.accumulate(dest, ptr(p.constraints[i]!), n, a, b, c, d);
  }
  for (let i = 0; i < n; i += block) active.normalize(dest, n, i, block, reciprocal(i));
  for (let k = 0; k < 4; k++) cols[k]!.set(mem.subarray(out + n * k, out + n * (k + 1)));
  return true;
}

// BLAKE2s(digest || nonce.to_le_bytes()) in increasing nonce order.
export function fastGrind(bytes: Uint8Array, bits: number, highWords = 2 ** 32) {
  if (!active?.hash10 || bits < 14) return;
  const arena = new Uint32Array(scratch(64), base, 16);
  arena.set(new Uint32Array(bytes.slice().buffer));
  const mask = 2 ** bits - 1,
    n = pool ? 524288 : 65536;
  for (let hi = 0; hi < highWords; hi++)
    for (let lo = 0; lo < 2 ** 32; lo += n) {
      if (pool) pool.dispatch('grindRange', n, base, hi, lo, mask);
      else active.grindRange(0, n, base, hi, lo, mask);
      // Report the first hit in nonce order regardless of worker completion order.
      for (let j = 0; j < (pool?.count ?? 1); j++) {
        const offset = arena[8 + j]!;
        if (offset < n) return (BigInt(hi) << 32n) + BigInt(lo + offset);
      }
    }
  throw Error('nonce exhausted');
}
// Pack the low basis once per sample point. Keep only the immutable terms
// in the closure, since other kernels can overwrite scratch between columns.
export function blockSampler(low: Q[]) {
  if (!active?.sampleBlock || low.length < 128 || low.length > 16384) return;
  const terms = new Uint32Array(4 * low.length);
  for (let i = 0; i < low.length; i++) put(terms, 4 * i, low[i]!);
  return (poly: Uint32Array, blocks: Uint32Array) => {
    const n = Math.min(poly.length, low.length);
    if (!active?.sampleBlock || n < 128) return false;
    if (n % 4 || poly.length % n || blocks.length !== 4 * (poly.length / n))
      throw Error('invalid polynomial blocks');
    // Bound the working set to 64 blocks (4 MiB of coefficients).
    const batch = Math.min(64, blocks.length / 4);
    const start = 4 * n, out = start + batch * n, size = out + 4 * batch;
    const a = new Uint32Array(scratch(4 * size), base, size);
    a.set(terms.subarray(0, start));
    const src = base + 4 * start, dst = base + 4 * out;
    for (let i = 0; i < blocks.length; i += 4 * batch) {
      const width = Math.min(4 * batch, blocks.length - i);
      a.set(poly.subarray((i / 4) * n, ((i + width) / 4) * n), start);
      if (pool && active.sampleRange && width * n >= 4 * 131072 && width % (4 * pool.count) === 0)
        pool.dispatch('sampleRange', width, src, base, n, dst);
      else
        for (let j = 0; j < width; j += 4)
          active.sampleBlock(src + j * n, base, n, dst + 4 * j);
      blocks.set(a.subarray(out, out + width), i);
    }
    return true;
  };
}
