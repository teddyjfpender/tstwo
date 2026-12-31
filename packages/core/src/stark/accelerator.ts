import { createLanes } from './lanes';
import type { Program } from './air';
import { inv, type Q } from './math';
import type { Transform } from './plan';
// Only trusted, locally built kernels belong here. The verifier never loads
// code from a proof. The default prover does not require WebAssembly.
type HashKernel = (src: number, dst: number, n: number) => void;
interface Exports {
  grindRange: (
    first: number,
    last: number,
    src: number,
    hi: number,
    lo: number,
    mask: number,
  ) => number;
  transformRange: (...args: number[]) => number;
  sampleBlock: (poly: number, terms: number, n: number, out: number) => void;
  appendGroup: (n: number, prev: number, out: number, power: number) => void;
  tableAir: (
    n: number,
    fixed: number,
    count: number,
    step: number,
    buf: number,
    scale: number,
  ) => void;
  column: (op: number, dest: number, a: number, b: number, n: number) => void;
  accumulate: (
    out: number,
    src: number,
    n: number,
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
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
    columnMajor: number,
  ) => number;
  memory: { buffer: ArrayBuffer; grow: (pages: number) => number };
  hash1: HashKernel;
  hash10: HashKernel;
  hash17: HashKernel;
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
let pool: Awaited<ReturnType<typeof createLanes>> | undefined;
export async function enableParallelKernels(bytes: Uint8Array, url: string, count: number) {
  const next = await createLanes(bytes, url, count);
  pool?.close();
  pool = next;
  active = next.exports as unknown as Exports;
}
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
  disableProverKernels();
  active = wasm.exports as unknown as Exports;
}
export function disableProverKernels() {
  pool?.close();
  pool = undefined;
  active = undefined;
}
export const usingKernels = () => active !== undefined;
function scratch(n: number) {
  const mem = active!.memory;
  const delta = base + n - mem.buffer.byteLength;
  if (delta > 0) mem.grow(Math.ceil(delta / 65536));
  return mem.buffer;
}
// One shared slot per worker. The caller owns each slot until it submits
// a batch, then waits for the digest bytes before reusing the slot.
type HashBatch = (
  n: number,
  width: number,
  pack: (offset: number, size: number, dst: Uint8Array) => void,
) => Uint8Array;
let hashBatch: HashBatch | undefined;
export function setHashBatch(batch?: HashBatch) {
  hashBatch = batch;
}
export function hashPacked(n: number, w: number, input: Uint8Array, output: Uint8Array) {
  const len = 4 * n * w;
  const buf = scratch(len + n * 32);
  new Uint8Array(buf, base, len).set(input.subarray(0, len));
  active![('hash' + w) as 'hash4'](base, base + len, n);
  output.set(new Uint8Array(buf, base + len, n * 32));
}
function packRows(
  n: number,
  w: number,
  width: number,
  input: Uint8Array,
  children?: Uint8Array,
  row?: (i: number) => ArrayLike<number>,
) {
  if (children && width) {
    const data = new Uint32Array(input.buffer, input.byteOffset, n * w);
    const src = new DataView(children.buffer, children.byteOffset, children.byteLength);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < 16; j++) data[i * w + j] = src.getUint32(i * 64 + 4 * j, true);
      const r = row!(i);
      for (let j = 0; j < width; j++) data[i * w + 16 + j] = r[j]!;
    }
  } else if (children) input.set(children);
  else {
    const words = new Uint32Array(input.buffer, input.byteOffset, n * w);
    for (let i = 0; i < n; i++) {
      const r = row!(i);
      for (let j = 0; j < w; j++) words[i * w + j] = r[j]!;
    }
  }
}
// The wide leaves of a Cairo trace are already column-major. Copy one
// contiguous span per column and let SIMD load adjacent rows directly.
export function columnLeaves(n: number, cols: Uint32Array[], child?: Uint8Array) {
  // FRI already stores four adjacent limbs per row.
  const packed = cols.length === 1 && cols[0]!.length === 4 * n;
  const width = packed ? 4 : cols.length, batch = Math.min(n, 262144);
  if (!pool || !active || n < 16384 || n % batch || n % (4 * pool.count) ||
      (!packed && ((width !== 16 && width !== 32) || cols.some(c => c.length !== n)))) return;
  if (child && (!packed || child.length !== 32)) return;
  const op = child ? 'hashPrefix' : packed ? 'hash4' : width === 16 ? 'hashCols16' : 'hashCols32';
  if (!(op in active)) return;
  const size = batch * width;
  const prefix = 4 * size + 32 * batch;
  const memory = scratch(prefix + 32);
  if (child) new Uint8Array(memory, base + prefix, 32).set(child);
  const input = new Uint32Array(memory, base, size);
  const output = new Uint8Array(memory, base + 4 * size, 32 * batch);
  const result = new Uint8Array(32 * n);
  for (let i = 0; i < n; i += batch) {
    if (packed) input.set(cols[0]!.subarray(4 * i, 4 * (i + batch)));
    else for (let j = 0; j < width; j++) input.set(cols[j]!.subarray(i, i + batch), j * batch);
    pool.dispatch(op, batch, base, base + 4 * size, packed ? 4 : 1, child ? base + prefix : batch * 4);
    result.set(output, i * 32);
  }
  return result;
}
export function fastLevel(
  n: number,
  width: number,
  children?: Uint8Array,
  row?: (i: number) => ArrayLike<number>,
  target?: Uint8Array,
): Uint8Array | undefined {
  if (!active || n < 4 || n % 4) return;
  const w = children ? 16 + width : width;
  if (![1, 4, 8, 10, 16, 17, 18, 20, 21, 24, 26, 32, 48, 73].includes(w)) return;
  const kernel = active[('hash' + w) as 'hash4'];
  if (!kernel) return;
  if (hashBatch && w <= 73 && n >= 262144) {
    return hashBatch(n, w, (i, m, dst) =>
      packRows(
        m,
        w,
        width,
        dst,
        children?.subarray(i * 64, (i + m) * 64),
        row ? (j) => row(i + j) : undefined,
      ),
    );
  }
  if (n > 262144) {
    const out = new Uint8Array(32 * n);
    for (let i = 0; i < n; i += 262144) {
      const m = Math.min(262144, n - i);
      fastLevel(
        m,
        width,
        children?.subarray(i * 64, (i + m) * 64),
        row ? (j) => row(i + j) : undefined,
        out.subarray(i * 32, (i + m) * 32),
      );
    }
    return out;
  }
  const len = n * w * 4;
  if (len + 32 * n > maxBytes) return;
  const buf = scratch(len + 32 * n);
  packRows(n, w, width, new Uint8Array(buf, base, len), children, row);
  if (pool && n >= 16384 && n % (4 * pool.count) === 0)
    pool.dispatch(('hash' + w) as 'hash4', n, base, base + len, w);
  else kernel(base, base + len, n);
  const view = new Uint8Array(buf, base + len, 32 * n);
  if (target) {
    target.set(view);
    return target;
  }
  return view.slice();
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
    const top = () => active!.transformRange(0, n, ...args, split, used);
    if (!inverse) {
      for (let j = used; j < n; j *= 2) data.copyWithin(j, 0, j);
      top();
    }
    pool.dispatch('transformRange', n, ...args, 1, split);
    if (inverse) top();
  } else active!.transform(...args, used);
}
// Reuse both twiddle tables across one extension job. Each forward
// transform consumes the inverse output still resident in scratch.
export function extendColumns({ columns, from, to }: Transform) {
  const m = from?.x.length, n = to.x.length;
  if (!active || !m || m < 65536 || n !== 2 * m || columns.length < 4 ||
      4 * (2 * n + m) > maxBytes || columns.some(v => v.length !== m)) return;
  const buf = scratch(4 * (2 * n + m));
  const data = new Uint32Array(buf, base, n), half = data.subarray(0, m);
  const backward = base + 4 * n, forward = backward + 4 * m;
  copyTables(new Uint32Array(buf, backward, m), from.backward);
  copyTables(new Uint32Array(buf, forward, n), to.forward);
  const coefficients: Uint32Array[] = [], evals: Uint32Array[] = [];
  const normalizer = inv(m);
  for (const v of columns) {
    let i = 0;
    while (i < m && v[i] === 0) i++;
    if (i === m) {
      coefficients.push(new Uint32Array(m));
      evals.push(new Uint32Array(n));
      continue;
    }
    half.set(v);
    transform(half, m, backward, true, normalizer);
    coefficients.push(half.slice());
    transform(data, m, forward, false, 1);
    evals.push(data.slice());
  }
  return { coefficients, evals };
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
  line: Uint32Array,
  circle: Uint32Array | undefined,
  x: Uint32Array | undefined,
  y: Uint32Array | undefined,
  alpha: Q,
  alpha2: Q,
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
  return a.slice(out, out + n * 4);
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
  const n = xs.length,
    w = weights.length,
    px = 16 + 4 * w,
    py = px + n,
    rows = py + n,
    temp = rows + n * w,
    out = temp + 4 * n;
  const size = (out + 4 * n) * 4;
  if (!active || n < 128) return;
  if (size > maxBytes) {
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
  const a = new Uint32Array(scratch(size), base, size / 4);
  put(a, 0, x);
  put(a, 4, y);
  put(a, 8, slope);
  put(a, 12, intercept);
  for (let i = 0; i < w; i++) put(a, 16 + 4 * i, weights[i]!);
  a.set(xs, px);
  a.set(ys, py);
  if (sources) for (let j = 0; j < w; j++) a.set(sources[cols[j]!]!, rows + j * n);
  else
    for (let i = 0; i < n; i++) {
      const r = row(i);
      for (let j = 0; j < w; j++) a[rows + i * w + j] = r[cols[j]!]!;
    }
  const args = [
    n,
    w,
    base,
    base + 4 * px,
    base + 4 * py,
    base + 4 * rows,
    base + 4 * temp,
    base + 4 * out,
    sources ? 1 : 0,
  ] as const;
  if (pool && n >= 16384 && n % (4 * pool.count) === 0) pool.dispatch('quotientRange', n, ...args);
  else if (!active.quotient(...args)) throw new Error('zero denominator');
  if (destination) {
    if (power) {
      put(a, 0, power);
      a.set(destination, temp);
      active.appendGroup(n, base + 4 * temp, base + 4 * out, base);
    }
    destination.set(a.subarray(out, out + 4 * n));
    return [];
  }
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
export function fastTable(
  p: Program,
  cols: Uint32Array[],
  extra: Uint32Array[],
  weights: Q[],
  start: number,
  out: Uint32Array[],
  shift: Q,
  coefficients: Q[][],
  inv: (i: number) => number,
  previous: (i: number) => number,
) {
  if (!active?.tableAir || p.log < 8) return false;
  const n = Math.min(65536, 2 ** p.log),
    batches = extra.length / 4,
    all = cols.concat(extra);
  const header =
    4 + coefficients.length * 4 * (1 + p.fixed) + 4 * batches + ('tableRange' in active ? 128 : 16);
  // Stagger wide column starts by one cache line. With a power-of-two
  // stride every simultaneous load would hit the same cache set.
  const stride = pool && n >= 8192 && all.length > 16 ? n + 16 : n;
  const size = header + stride * (all.length + 8);
  if (4 * size > maxBytes) return false;
  const buf = new Uint32Array(scratch(4 * size), base, size);
  put(buf, 0, shift);
  let ptr = 4;
  for (const row of coefficients)
    for (const q of row) {
      put(buf, ptr, q);
      ptr += 4;
    }
  for (let j = 0; j < batches; j++) {
    put(buf, ptr, weights[start + j]!);
    ptr += 4;
  }
  for (let i = 0; i < 2 ** p.comp; i += n) {
    for (let k = 0; k < all.length; k++) buf.set(all[k]!.subarray(i, i + n), header + stride * k);
    const a = header + stride * all.length;
    for (let j = 0; j < n; j++) {
      const prev = previous(i + j);
      for (let h = 0; h < 4; h++) buf[a + h * stride + j] = extra[extra.length - 4 + h]![prev]!;
    }
    const args = [stride, p.fixed, coefficients.length, p.batchSize, base, inv(i)] as const;
    if (pool && n >= 8192) pool.dispatch('tableRange', n, ...args);
    else active.tableAir(...args);
    for (let h = 0; h < 4; h++) out[h]!.set(buf.subarray(a + (4 + h) * stride, a + (4 + h) * stride + n), i);
  }
  return true;
}

// Keep the common low basis in kernel scratch across all 16K blocks of a
// single polynomial. Consume the closure before any other kernel is run.
export function blockSampler(low: Q[]) {
  const wasm = active;
  if (!wasm?.sampleBlock || low.length !== 16384) return;
  const n = low.length;
  const a = new Uint32Array(scratch(20 * n + 16), base, 5 * n + 4);
  for (let i = 0; i < n; i++) put(a, n + 4 * i, low[i]!);
  const offset = 5 * n;
  return (poly: Uint32Array): Q => {
    if (poly.length !== n) throw Error('invalid polynomial block');
    a.set(poly);
    wasm.sampleBlock(base, base + 4 * n, n, base + 4 * offset);
    return [a[offset]!, a[offset + 1]!, a[offset + 2]!, a[offset + 3]!];
  };
}
