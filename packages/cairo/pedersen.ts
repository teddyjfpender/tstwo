import { mod, inv, prime } from './felt';
import { check } from '../core/src/stark/math';

// Jacobian coordinates for the public Cairo Pedersen tables. Variable time,
// for witness generation only. Z = 0 denotes the identity.
class ProjectivePoint {
  constructor(readonly x: bigint, readonly y: bigint, readonly z: bigint) {}
  negate() { return new ProjectivePoint(this.x, mod(-this.y), this.z); }
  toAffine() {
    const t = inv(this.z), t2 = mod(t * t);
    return { x: mod(this.x * t2), y: mod(this.y * t2 * t) };
  }
  double() {
    const { x, y, z } = this;
    const yy = mod(y * y), zz = mod(z * z);
    const s = mod(4n * x * yy), m = mod(3n * x * x + zz * zz);
    const nx = mod(m * m - 2n * s);
    return new ProjectivePoint(nx, mod(m * (s - nx) - 8n * yy * yy), mod(2n * y * z));
  }
  add(q: ProjectivePoint): ProjectivePoint {
    if (!this.z) return q;
    if (!q.z) return this;
    const a = mod(this.z * this.z), b = mod(q.z * q.z);
    const u = mod(this.x * b), s = mod(this.y * b * q.z);
    const h = mod(q.x * a - u), r = mod(q.y * a * this.z - s);
    if (!h && !r) return this.double();
    const hh = mod(h * h), hhh = mod(hh * h), v = mod(u * hh);
    const x = mod(r * r - hhh - 2n * v);
    return new ProjectivePoint(x, mod(r * (v - x) - s * hhh), mod(this.z * q.z * h));
  }
  multiplyUnsafe(n: bigint) {
    let acc = new ProjectivePoint(1n, 1n, 0n);
    for (let p: ProjectivePoint = this; n > 0n; n >>= 1n, p = p.double())
      if (n & 1n) acc = acc.add(p);
    return acc;
  }
}


// Standard Stark curve shift and generators, in the order used by Cairo.
const [shift, p0, p1, p2, p3] = [
  new ProjectivePoint(
    2089986280348253421170679821480865132823066470938446095505822317253594081284n,
    1713931329540660377023406109199410414810705867260802078187082345529207694986n,
    1n,
  ),
  new ProjectivePoint(
    996781205833008774514500082376783249102396023663454813447423147977397232763n,
    1668503676786377725805489344771023921079126552019160156920634619255970485781n,
    1n,
  ),
  new ProjectivePoint(
    2251563274489750535117886426533222435294046428347329203627021249169616184184n,
    1798716007562728905295480679789526322175868328062420237419143593021674992973n,
    1n,
  ),
  new ProjectivePoint(
    2138414695194151160943305727036575959195309218611738193261179310511854807447n,
    113410276730064486255102093846540133784865286929052426931474106396135072156n,
    1n,
  ),
  new ProjectivePoint(
    2379962749567351885752724891227938183011949129833673362440656643086021394946n,
    776496453633298175483985398648758586525933812536653089401905292063708816422n,
    1n,
  ),
] as const;
const windowSize = 1 << 18;
export const blocks = [p0, p1, p2, p3].flatMap((point, i) => {
  if (i % 2) return [{ point, size: 16 }];
  return Array.from({ length: 14 }, (_, j) => ({
    point: point.multiplyUnsafe(1n << BigInt(j * 18)),
    size: windowSize,
  }));
});
export const first = shift.negate();
type Point = [bigint, bigint];
export function pedersenLookup() {
  const cache = new Map<number, Point>();
  function get(row: number): Point {
    const hit = cache.get(row);
    if (hit) return hit;
    let k = row;
    for (const { point, size } of blocks) {
      if (k < size) {
        const { x, y } = first.add(point.multiplyUnsafe(BigInt(k))).toAffine();
        const p: Point = [x, y];
        cache.set(row, p);
        return p;
      }
      k -= size;
    }
    throw Error('Pedersen table index out of bounds');
  }
  function step([chain, round, [offset, digits, [x, y]]]: [
    number,
    number,
    [number, number[], Point],
  ]) {
    check(round < 14 && digits[0]! < windowSize, 'invalid Pedersen round');
    const [a, b] = get(offset + round * windowSize + digits[0]!);
    const slope = mod((b - y) * inv(mod(a - x)));
    const nx = mod(slope * slope - x - a),
      ny = mod(slope * (x - nx) - y);
    return [chain, round + 1, [offset, [...digits.slice(1), 0], [nx, ny]]];
  }
  return { get, step };
}

// Fill one window by doubling its populated prefix, then advance whole
// batches by a constant stride. Each batch needs only one field inversion.
export function fillPedersen(columns: Uint32Array[], lane = 0, lanes = 1, collect?: () => void) {
  const { x: x0, y: y0 } = first.toAffine(),
    batch = 4096;
  const xs: bigint[] = [x0],
    ys: bigint[] = [y0],
    prefix: bigint[] = [];
  let offset = 0;
  function write(k: number, i: number, v: bigint) {
    for (let j = 0; j < 28; j += 4) {
      const w = Number(v & 0xfffffffffn);
      columns[k + j]![i] = w & 511;
      columns[k + j + 1]![i] = (w >>> 9) & 511;
      columns[k + j + 2]![i] = (w >>> 18) & 511;
      columns[k + j + 3]![i] = Math.floor(w / 134217728);
      v >>= 36n;
    }
  }
  for (const [index, { point, size }] of blocks.entries()) {
    if (index % lanes !== lane) {
      offset += size;
      continue;
    }
    xs[0] = x0;
    ys[0] = y0;
    let stride = point;
    const n = Math.min(batch, size);
    for (let start = 1; start < size;) {
      const len = Math.min(start, n),
        dst = start < n ? start : 0;
      const { x, y } = stride.toAffine();
      let prod = 1n;
      for (let j = 0; j < len; j++) {
        prefix[j] = prod;
        prod = mod(prod * (x - xs[j]!));
      }
      let t = inv(prod);
      for (let j = len - 1; j >= 0; j--) {
        const a = xs[j]!,
          b = ys[j]!;
        const m = mod(mod(t * prefix[j]!) * (y - b));
        t = mod(t * (x - a));
        const nx = mod(m * m - a - x);
        xs[dst + j] = nx;
        ys[dst + j] = mod(m * (a - nx) - b);
      }
      if (start < n) stride = stride.double();
      start += len;
      if (start % 32768 === 0) collect?.();
      if (start >= n)
        for (let j = 0; j < n; j++) {
          write(0, offset, xs[j]!);
          write(28, offset++, ys[j]!);
        }
    }
  }
  // Lane zero owns the first row and the padding that repeats it.
  if (lane === 0) for (const col of columns) col.fill(col[0]!, offset);
}

export function pedersen(x: bigint, y: bigint) {
  check(x >= 0n && x < prime && y >= 0n && y < prime, 'noncanonical Pedersen input');
  const mask = (1n << 248n) - 1n;
  return shift.add(p0.multiplyUnsafe(x & mask)).add(p1.multiplyUnsafe(x >> 248n))
    .add(p2.multiplyUnsafe(y & mask)).add(p3.multiplyUnsafe(y >> 248n)).toAffine().x;
}
