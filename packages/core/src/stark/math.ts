import { fastBatchInverse, fastTransform, packedTwiddles } from './packed-domain';
// Numerical kernels for Stwo's M31[i][u], where i² = -1 and u² = 2+i.
// Tuples are in the same order as the four u32s in Rust's QM31.
import { powMinusTwo, P, addM31 as add, subM31 as sub, mulM31 as mul } from '../fields/m31';
import { QM31 } from '../fields/qm31';

export type Q = [number, number, number, number];
export const zero: Q = [0, 0, 0, 0];
export const one: Q = [1, 0, 0, 0];
export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}
export function unbox(v: QM31): Q {
  return [v.c0.real.value, v.c0.imag.value, v.c1.real.value, v.c1.imag.value];
}
export const box = (v: Q) => QM31.from_u32_unchecked(...v);
export function inv(v: number) {
  check(v !== 0, '0 has no inverse');
  return powMinusTwo(v);
}
export const neg = (v: number) => (v === 0 ? 0 : P - v);
export const plus = (x: Q, y: Q): Q => [
  add(x[0], y[0]),
  add(x[1], y[1]),
  add(x[2], y[2]),
  add(x[3], y[3]),
];
export const minus = (x: Q, y: Q): Q => [
  sub(x[0], y[0]),
  sub(x[1], y[1]),
  sub(x[2], y[2]),
  sub(x[3], y[3]),
];
export const scale = (x: Q, y: number): Q => [
  mul(x[0], y),
  mul(x[1], y),
  mul(x[2], y),
  mul(x[3], y),
];
export const conjugate = (x: Q): Q => [x[0], x[1], neg(x[2]), neg(x[3])];
export const equal = (x: Q, y: Q) => x.every((v, i) => v === y[i]);
// Invert via the two quadratic norms, keeping all intermediates unboxed.
export function inverse([a,b,c,d]: Q): Q {
  const r = sub(mul(c,c), mul(d,d)), s = mul(add(c,c), d);
  const x = sub(sub(mul(a,a), mul(b,b)), sub(add(r,r),s));
  const y = sub(mul(add(a,a), b), add(add(s,s),r));
  const k = inv(add(mul(x,x), mul(y,y)));
  const u = mul(k,x), v = mul(k,y);
  return [
    add(mul(a,u), mul(b,v)), sub(mul(b,u), mul(a,v)),
    neg(add(mul(c,u), mul(d,v))), sub(mul(c,v), mul(d,u)),
  ];
}

export function times(x: Q, y: Q): Q {
  const a = x[0],
    b = x[1],
    c = x[2],
    d = x[3],
    e = y[0],
    f = y[1],
    g = y[2],
    h = y[3];
  const r = sub(mul(c, g), mul(d, h)),
    s = add(mul(c, h), mul(d, g));
  return [
    add(sub(mul(a, e), mul(b, f)), sub(add(r, r), s)),
    add(add(mul(a, f), mul(b, e)), add(add(s, s), r)),
    add(sub(mul(a, g), mul(b, h)), sub(mul(c, e), mul(d, f))),
    add(add(mul(a, h), mul(b, g)), add(mul(c, f), mul(d, e))),
  ];
}

export function batchInverse(values: Uint32Array): Uint32Array {
  const packed = fastBatchInverse(values);
  if (packed) return packed;
  const out = new Uint32Array(values.length);
  let acc = 1;
  for (let i = 0; i < values.length; i++) {
    out[i] = acc;
    acc = mul(acc, values[i]!);
  }
  acc = inv(acc);
  for (let i = values.length - 1; i >= 0; i--) {
    out[i] = mul(out[i]!, acc);
    acc = mul(acc, values[i]!);
  }
  return out;
}

export type Point = { x: Q; y: Q };
export function randomPoint(t: Q): Point {
  const t2 = times(t, t),
    denom = inverse(plus(one, t2));
  return { x: times(minus(one, t2), denom), y: times(plus(t, t), denom) };
}
export const doubleX = (x: Q) => minus(scale(times(x, x), 2), one);
export const doubleBaseX = (x: number) => sub(mul(add(x, x), x), 1);

type Pair = [number, number];
function rotate([x, y]: Pair, [a, b]: Pair): Pair {
  return [sub(mul(x, a), mul(y, b)), add(mul(x, b), mul(y, a))];
}
const generators: Pair[] = [];
generators[31] = [2, 1268011823];
for (let i = 30; i >= 0; i--) generators[i] = rotate(generators[i + 1]!, generators[i + 1]!);

export function reverse(x: number, bits: number): number {
  x = ((x >>> 1) & 0x55555555) | ((x & 0x55555555) << 1);
  x = ((x >>> 2) & 0x33333333) | ((x & 0x33333333) << 2);
  x = ((x >>> 4) & 0x0f0f0f0f) | ((x & 0x0f0f0f0f) << 4);
  x = ((x >>> 8) & 0x00ff00ff) | ((x & 0x00ff00ff) << 8);
  return bits ? ((x >>> 16) | (x << 16)) >>> (32 - bits) : 0;
}

// Sparse point lookup for verification. Never allocate the prover domain here.
export function at(log: number, index: number): Pair {
  let p = generators[log + 1]!;
  for (let i = 1; i < log; i++) if (index & (1 << i)) p = rotate(p, generators[i]!);
  return index & 1 ? [p[0], neg(p[1])] : p;
}

// In bit-reversed order the x stage stores (a,b) for every eight
// points. The y stage is a signed permutation of the same pair. Signs
// and permutations commute with inversion since no twiddle is zero.
function circleStage(x: Uint32Array) {
  const y = new Uint32Array(x.length * 2);
  for (let i = 0; i < x.length; i += 2) {
    const a = x[i]!, b = x[i + 1]!;
    y[2 * i] = b;
    y[2 * i + 1] = P - b;
    y[2 * i + 2] = P - a;
    y[2 * i + 3] = a;
  }
  return y;
}

// The first circle butterfly uses y, then x, then 2x²-1 and its iterates.
// Each stage pairs consecutive blocks of increasing power-of-two width.
export class Domain {
  readonly size: number;
  readonly forward: Uint32Array[] = [];
  private inverses?: Uint32Array[];
  private xs?: Uint32Array;
  private ys?: Uint32Array;
  private readonly larger?: Domain;
  get backward() {
    // Extension domains need no inverse twiddles until interpolation or FRI.
    if (this.inverses) return this.inverses;
    if (this.log < 3) return this.inverses = this.forward.map(batchInverse);
    const stages: Uint32Array[] = this.larger
      ? this.larger.backward.slice(this.larger.log - this.log + 1)
      : this.forward.slice(1).map(batchInverse);
    return this.inverses = [circleStage(stages[0]!), ...stages];
  }

  constructor(readonly log: number, larger?: Domain) {
    const n = this.size = 2 ** log;
    if (larger && log >= 3 && log < larger.log) {
      // Repeated doubling on the canonical circle puts all x stages of
      // a smaller domain at the end of the larger one's twiddle table.
      this.larger = larger;
      const stages = larger.forward.slice(larger.log - log + 1);
      this.forward.push(circleStage(stages[0]!), ...stages);
      return;
    }
    const packed = packedTwiddles(log, generators, at);
    if (packed) {
      this.forward.push(...packed);
      return;
    }
    const [x0, y0] = generators[log + 1]!;
    if (log < 3) {
      if (log === 1) this.forward.push(Uint32Array.of(y0));
      if (log === 2) this.forward.push(Uint32Array.of(y0, neg(y0)), Uint32Array.of(x0));
      return;
    }

    // In bit-reversed order the low bits conjugate, negate and rotate by
    // -i. One rotation therefore supplies all eight points of a block.
    const y = new Uint32Array(n / 2), x = new Uint32Array(n / 4);
    this.forward.push(y, x);
    const write = (base: number, a: number, b: number) => {
      const i = base / 2, j = base / 4;
      y[i] = b;
      y[i + 1] = neg(b);
      y[i + 2] = neg(a);
      y[i + 3] = a;
      x[j] = a;
      x[j + 1] = b;
    };
    write(0, x0, y0);
    for (let k = 3; k < log; k++) {
      const half = 2 ** k, [a, b] = generators[k]!;
      for (let i = 0; i < half; i += 8) {
        const u = x[i / 4]!, v = y[i / 2]!;
        write(half + i, sub(mul(u, a), mul(v, b)), add(mul(u, b), mul(v, a)));
      }
    }
    for (let s = 2; s < log; s++) {
      const t = new Uint32Array(n >>> (s + 1)), prev = this.forward[s - 1]!;
      for (let j = 0; j < t.length; j++) t[j] = doubleBaseX(prev[2 * j]!);
      this.forward.push(t);
    }
  }

  // The prover streams aligned tiles straight out of the compact tables.
  // Other callers can still request a full coordinate column.
  get x() {
    return this.xs ??= this.fillX(new Uint32Array(this.size), 0);
  }
  get y() {
    return this.ys ??= this.fillY(new Uint32Array(this.size), 0);
  }
  /** Fill one four-row-aligned interval of a circle quotient. */
  coordinates(start: number, x: Uint32Array, y: Uint32Array) {
    check(Number.isInteger(start) && start >= 0 && start % 4 === 0 && x.length === y.length &&
      x.length % 4 === 0 && start + x.length <= this.size, 'invalid coordinate range');
    this.fillX(x, start);
    this.fillY(y, start);
  }
  private fillX(x: Uint32Array, start: number) {
    if (this.log < 2) x.fill(generators[this.log + 1]![0]);
    else {
      const t = this.forward[1]!;
      for (let i = 0, j = start >>> 2; i < x.length; i += 4) {
        const a = t[j++]!;
        x[i] = x[i + 1] = a;
        x[i + 2] = x[i + 3] = neg(a);
      }
    }
    return x;
  }
  private fillY(y: Uint32Array, start: number) {
    if (this.log) {
      const t = this.forward[0]!;
      for (let i = 0, j = start >>> 1; i < y.length; i += 2) {
        const a = t[j++]!;
        y[i] = a;
        y[i + 1] = neg(a);
      }
    }
    return y;
  }

  transform(input: Uint32Array, interpolate: boolean): Uint32Array {
    const n = this.size;
    check(interpolate ? input.length === n : input.length <= n, 'incorrect FFT length');
    // A zero trace and its extension vanish on every domain.
    if (n >= 16384) {
      let i = 0;
      while (i < input.length && input[i] === 0) i++;
      if (i === input.length) return new Uint32Array(n);
    }
    const fast = fastTransform(
      input,
      n,
      interpolate ? this.backward : this.forward,
      interpolate,
      interpolate ? inv(n) : 1,
    );
    if (fast) return fast;
    const a = new Uint32Array(n);
    a.set(input);
    for (let i = 0; i < this.log; i++) {
      const s = interpolate ? i : this.log - 1 - i;
      const t = (interpolate ? this.backward : this.forward)[s]!;
      const h = 1 << s;
      for (let j = 0; j < t.length; j++) {
        const w = t[j]!,
          start = j * 2 * h;
        for (let k = start; k < start + h; k++) {
          const u = a[k]!,
            v = a[k + h]!;
          if (interpolate) {
            a[k] = add(u, v);
            a[k + h] = mul(sub(u, v), w);
          } else {
            const z = mul(w, v);
            a[k] = add(u, z);
            a[k + h] = sub(u, z);
          }
        }
      }
    }
    if (interpolate) {
      const normalizer = inv(n);
      for (let i = 0; i < n; i++) a[i] = mul(a[i]!, normalizer);
    }
    return a;
  }
}

// Reuse the same basis for every column sampled at this point.
export function basis(p: Point, log: number): Q[] {
  const terms = [one];
  let x = p.x;
  for (let i = 0; i < log; i++) {
    const factor = i === 0 ? p.y : x;
    for (let j = 0; j < 1 << i; j++) terms.push(times(terms[j]!, factor));
    if (i > 0) x = doubleX(x);
  }
  return terms;
}
export function sample(poly: Uint32Array, terms: Q[]): Q {
  let a = 0,
    b = 0,
    c = 0,
    d = 0;
  for (let i = 0; i < poly.length; i++) {
    const v = poly[i]!,
      t = terms[i]!;
    a = add(a, mul(t[0], v));
    b = add(b, mul(t[1], v));
    c = add(c, mul(t[2], v));
    d = add(d, mul(t[3], v));
  }
  return [a, b, c, d];
}

// On the expanded domain one trace step advances 2^(expansion-1)
// positions in the half coset, backwards on its conjugate half.
export function shiftedIndex(i: number, log: number, traceLog: number, offset: number) {
  if (!offset) return i;
  const delta = offset * 2 ** (log - traceLog - 1);
  const j = reverse(i >>> 1, log - 1) + (i & 1 ? -delta : delta);
  return 2 * reverse(j & (2 ** (log - 1) - 1), log - 1) + (i & 1);
}
// A single trace step backwards decrements the reversed trace coordinate
// on even rows and increments it on odd rows. Flip leading zeros through
// the first one (leading ones on the conjugate half), preserving coset bits.
export function previousIndex(i: number, block: number) {
  const mask = block - 1;
  const coordinate = ((i >>> 1) ^ -(i & 1)) & mask;
  // Keep clz32 below 32, including wraparound when all trace bits flip.
  const flips = (0x80000000 >> Math.clz32(coordinate | 1)) & mask;
  return i ^ (flips << 1);
}
export function shiftedPoint(p: Point, log: number, offset: number): Point {
  let r: Pair = [1, 0];
  for (let i = 0; i < log; i++) if (offset & (1 << i)) r = rotate(r, generators[log - i]!);
  return {
    x: minus(scale(p.x, r[0]), scale(p.y, r[1])),
    y: plus(scale(p.y, r[0]), scale(p.x, r[1])),
  };
}
