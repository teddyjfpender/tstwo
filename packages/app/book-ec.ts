import { invert, mod } from '@noble/curves/abstract/modular';
import { Cairo } from './book-asm';
import { bookSweeps } from './book-sweeps';
import { partCount } from './part-count';

// Public-point benchmark from zkSecurity's stwo/ec/ec_add.cairo. The Cairo
// prime is smaller than the coordinate field, so each coordinate occupies
// three little-endian limbs. Only the generator is used as the starting point.
const p = (1n << 256n) - (1n << 32n) - 977n;
const gx = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const gy = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const base = 1n << 86n;
type Limb = { cell: number; value: bigint };
const split = (value: bigint) => [0n, 86n, 172n].map(shift => (value >> shift) & (base - 1n));
const generator = [...split(gx), ...split(gy)];

/** Build a deterministic public Cairo program. As in Cairo's secp library,
 * use off-VM hints for slopes and reduction witnesses. Here the hints are
 * fixed immediates, so the two interpreters need no callback or Python. */
function compile(n: number, point: bigint[]) {
  if (!Number.isInteger(n) || n <= 0 || n > 1024) throw Error('Unsupported doubling count');
  const c = new Cairo();
  const constant = (value: bigint) => ({ value, cell: c.constant(value) });
  const zero = constant(0n);
  const add = (a: Limb, b: Limb) => ({ cell: c.add(a.cell, b.cell), value: a.value + b.value });
  const sub = (a: Limb, b: Limb) => ({ cell: c.sub(a.cell, b.cell), value: a.value - b.value });
  const mul = (a: Limb, b: Limb) => ({ cell: c.mul(a.cell, b.cell), value: a.value * b.value });
  const scale = (a: Limb, k: bigint) => ({ cell: c.mulImm(a.cell, k), value: a.value * k });
  const product = (a: Limb[], b: Limb[]) => {
    const out: Limb[] = [];
    for (const [i, u] of a.entries()) for (const [j, v] of b.entries()) {
      const term = mul(u, v);
      out[i + j] = out[i + j] ? add(out[i + j]!, term) : term;
    }
    return out;
  };
  const subtract = (a: Limb[], b: Limb[]) => a.map((u, i) => b[i] ? sub(u, b[i]) : u);
  const sum = (a: Limb[]) => a.reduceRight((v, limb) => v * base + limb.value, 0n);
  const modulus = [p % base, p / base % base, p / (base * base)];
  let checked = 0;

  // Emit each coefficient of A - q*p plus its signed carry. Both products
  // and all intermediate sums fit well below the Cairo modulus. For the
  // slope identity every coefficient must cancel. For coordinates, Cairo
  // computes the low limbs and checks their width and the remaining carries.
  function reduce(a: Limb[], checkZero = false) {
    const value = sum(a), residue = mod(value, p);
    if (checkZero && residue) throw Error('Invalid point doubling slope');
    let q = (value - residue) / p;
    const columns = a.slice();
    for (let j = 0; j < 3; j++) {
      const digit = constant(q % base);
      q /= base;
      for (const [k, m] of modulus.entries()) columns[j + k] = sub(columns[j + k]!, scale(digit, m));
    }
    if (q) throw Error('Doubling reduction overflow');
    const out: Limb[] = [];
    let carry = 0n;
    for (const [i, coeff] of columns.entries()) {
      const t = coeff.value + carry, previous = carry;
      const digit = mod(t, base);
      carry = (t - digit) / base;
      const cell = c.addImm(coeff.cell, previous - base * carry);
      if (checkZero || i >= 3) c.equals(cell, zero.cell);
      else {
        c.write(c.rangeCheck96, checked++, c.mulImm(cell, 1024));
        out.push({ cell, value: digit });
      }
    }
    if (carry) throw Error('Unbalanced doubling carry');
    return out;
  }
  let x = point.slice(0, 3).map(constant), y = point.slice(3).map(constant);
  for (let i = 0; i < n; i++) {
    const slope = split(mod(3n * sum(x) ** 2n * invert(2n * sum(y), p), p)).map(constant);
    reduce(subtract(product(slope, y).map(v => scale(v, 2n)), product(x, x).map(v => scale(v, 3n))), true);
    const next = reduce(subtract(product(slope, slope), x.map(v => scale(v, 2n))));
    y = reduce(subtract(product(slope, subtract(x, next)), y));
    x = next;
  }
  const output = [...x, ...y];
  const program = c.finish(output.map(v => v.cell), { rangeCheck96: checked });
  return { program, expected: output.map(v => v.value) };
}

/** A single Cairo program starting at the public generator. */
export function doublingProgram(n: number) {
  return compile(n, generator).program;
}

/** Resume each part with its verified public output (segment 2). The six
 * limbs must match the endpoint used to prepare the Cairo witnesses. */
export function* doublingParts(n: number): Generator<ReturnType<Cairo['complete']>, void, bigint[]> {
  if (!bookSweeps.ec!.sizes.includes(n)) throw Error('Unsupported doubling count');
  const count = partCount('ec', n);
  let point = generator;
  for (let i = 0; i < count; i++) {
    const { program, expected } = compile(n / count, point);
    const output = yield program;
    if (!Array.isArray(output) || output.length !== expected.length || expected.some((v, j) => v !== output[j]))
      throw Error('Unexpected public doubling coordinates');
    point = output;
  }
}
