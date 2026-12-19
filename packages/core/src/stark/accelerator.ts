import type { Program } from './air';
import type { Q } from './math';
// Only trusted, locally built kernels belong here. The verifier never loads
// code from a proof. The default prover does not require WebAssembly.
type HashKernel = (src: number, dst: number, n: number) => void;
interface Exports {
  column: (op: number, dest: number, a: number, b: number, n: number) => void;
  accumulate: (out: number, src: number, n: number, a: number, b: number, c: number, d: number) => void;
  normalize: (out: number, n: number, offset: number, count: number, scalar: number) => void;
  foldLayer: (
    n: number,
    alpha: number,
    line: number,
    circle: number,
    x: number,
    y: number,
    out: number,
  ) => void;
  quotient: (
    n: number,
    w: number,
    constants: number,
    x: number,
    y: number,
    rows: number,
    temp: number,
    out: number,
  ) => number;
  memory: { buffer: ArrayBuffer; grow: (pages: number) => number };
  hash4: HashKernel;
  hash8: HashKernel;
  hash16: HashKernel;
  hash20: HashKernel;
  transform: (
    src: number,
    tw: number,
    n: number,
    inverse: number,
    normalizer: number,
    used: number,
  ) => void;
}
let active: Exports | undefined;
const base = 65536;
const maxBytes = 128 * 1024 * 1024;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
export function enableProverKernels(bytes: Uint8Array) {
  if (!littleEndian) throw Error('accelerator requires little-endian host');
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bytes)));
  for (const name of [
    'column',
    'accumulate',
    'normalize',
    'hash4',
    'hash8',
    'hash16',
    'hash20',
    'transform',
    'foldLayer',
    'quotient',
  ])
    if (typeof wasm.exports[name] !== 'function') throw Error('invalid prover kernel');
  active = wasm.exports as unknown as Exports;
}
export function disableProverKernels() {
  active = undefined;
}
export const usingKernels = () => active !== undefined;
function scratch(n: number) {
  const mem = active!.memory;
  const delta = base + n - mem.buffer.byteLength;
  if (delta > 0) mem.grow(Math.ceil(delta / 65536));
  return mem.buffer;
}
export function fastLevel(
  n: number,
  width: number,
  children?: Uint8Array,
  row?: (i: number) => ArrayLike<number>,
) {
  if (!active || n < 4 || n % 4) return;
  const w = children ? 16 + width : width;
  if (w !== 4 && w !== 8 && w !== 16 && w !== 20) return;
  const len = n * w * 4;
  if (len + 32 * n > maxBytes) return;
  const buf = scratch(len + 32 * n);
  if (children && width) {
    const data = new Uint32Array(buf, base, n * w);
    const src = new DataView(children.buffer, children.byteOffset, children.byteLength);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < 16; j++) data[i * w + j] = src.getUint32(i * 64 + 4 * j, true);
      const r = row!(i);
      for (let j = 0; j < width; j++) data[i * w + 16 + j] = r[j]!;
    }
  } else if (children) new Uint8Array(buf, base, len).set(children);
  else {
    const words = new Uint32Array(buf, base, n * w);
    for (let i = 0; i < n; i++) {
      const r = row!(i);
      for (let j = 0; j < w; j++) words[i * w + j] = r[j]!;
    }
  }
  active[w === 4 ? 'hash4' : w === 8 ? 'hash8' : w === 16 ? 'hash16' : 'hash20'](base, base + len, n);
  return new Uint8Array(buf, base + len, 32 * n).slice();
}
export function fastTransform(
  input: Uint32Array,
  n: number,
  tables: Uint32Array[],
  inverse: boolean,
  normalizer: number,
) {
  if (!active || n < 128 || n * 8 > maxBytes) return;
  const buf = scratch(n * 8);
  const data = new Uint32Array(buf, base, n);
  data.set(input);
  if (!input.length || input.length & (input.length - 1)) return;
  const tw = new Uint32Array(buf, base + 4 * n, n);
  let i = 0;
  for (const t of tables) {
    tw.set(t, i);
    i += t.length;
  }
  active.transform(base, base + 4 * n, n, Number(inverse), normalizer, input.length);
  return data.slice();
}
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
  line: Q[],
  circle: Q[] | undefined,
  x: Uint32Array | undefined,
  y: Uint32Array | undefined,
  alpha: Q,
  alpha2: Q,
) {
  const n = (line.length || circle!.length) / 2;
  const size = (12 + 22 * n) * 4;
  if (!active || n < 64 || size > maxBytes) return;
  const a = new Uint32Array(scratch(size), base, size / 4);
  put(a, 0, alpha);
  put(a, 4, alpha2);
  const l = 12,
    c = l + n * 8,
    px = c + n * 8,
    py = px + n,
    out = py + n;
  if (x) {
    a.set(x, px);
    for (let i = 0; i < line.length; i++) put(a, l + 4 * i, line[i]!);
  }
  if (y && circle) {
    a.set(y, py);
    for (let i = 0; i < circle.length; i++) put(a, c + 4 * i, circle[i]!);
  }
  active.foldLayer(
    n,
    base,
    x ? base + 4 * l : 0,
    y ? base + 4 * c : 0,
    base + 4 * px,
    base + 4 * py,
    base + 4 * out,
  );
  return result(a, out, n);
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
) {
  const n = xs.length,
    w = weights.length,
    px = 16 + 4 * w,
    py = px + n,
    rows = py + n,
    temp = rows + n * w,
    out = temp + 4 * n;
  const size = (out + 4 * n) * 4;
  if (!active || n < 128 || size > maxBytes) return;
  const a = new Uint32Array(scratch(size), base, size / 4);
  put(a, 0, x);
  put(a, 4, y);
  put(a, 8, slope);
  put(a, 12, intercept);
  for (let i = 0; i < w; i++) put(a, 16 + 4 * i, weights[i]!);
  a.set(xs, px);
  a.set(ys, py);
  for (let i = 0; i < n; i++) {
    const r = row(i);
    for (let j = 0; j < w; j++) a[rows + i * w + j] = r[cols[j]!]!;
  }
  if (
    !active.quotient(
      n,
      w,
      base,
      base + 4 * px,
      base + 4 * py,
      base + 4 * rows,
      base + 4 * temp,
      base + 4 * out,
    )
  )
    throw new Error('zero denominator');
  return result(a, out, n);
}

// A bounded fast path for unshifted polynomial AIRs. Shifted masks, LogUp
// and large working sets continue to use the streaming row evaluator.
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
