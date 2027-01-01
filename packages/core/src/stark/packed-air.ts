import { active, base, maxBytes, pool, scratch } from './kernel-runtime';
import { addM31, mulM31, subM31 } from '../fields/m31';
import type { Program } from './air';
import type { Elements } from './logup';
import { check, inv, minus, previousIndex, reverse, zero, type Q } from './math';

type Composition = {
  weights: Q[];
  start: number;
  shift: Q;
  lookup: Uint32Array[];
  reciprocal: (i: number) => number;
};
// Use the same compiled register indices as Program.base. Only the prover
// packs instructions. The verifier independently interprets the original AIR.
// Scratch holds at most 64 rows of intermediate values per worker, even for
// components with thousands of expressions.
export function packedAir(
  p: Program,
  elements: Elements,
  inputs: Uint32Array[],
  output: Uint32Array[],
  composition?: Composition,
) {
  // Small constraint-only AIRs fit in the straight-line column kernel.
  // Larger ones share the same bounded register tiles as LogUp.
  if (!active?.airRange || p.log < 4 || (!p.relations.length && (!composition || p.log < 13)) ||
      p.offsets.some(ms => ms.length !== 1 || ms[0] !== 0))
    return false;

  const batches = Math.ceil(p.relations.length / p.batchSize);
  const height = 2 ** p.log, rows = composition ? 2 ** p.comp : height;
  const columns = inputs.length + 4 * batches + (composition ? 8 : 0);
  // Header, three words per instruction, constraint registers and weights,
  // batch weights, then one descriptor and a weighted register per term.
  const header = 10 + p.bytecode.length + (composition ? 5 * p.constraints.length + 4 * batches : 0)
    + p.relations.reduce((n, r) => n + 6 + 5 * r.values.length, 0);
  let n = Math.min(height, 16384);
  while (n * columns > 2 ** 22) n /= 2;
  if (n < 16) return false;
  const laneWords = 4 + 64 * (p.ops.length + 16);
  const kernel = airKernel(n, header + n * columns, laneWords);
  if (!kernel) return false;
  const { data } = kernel;
  data.set([p.ops.length, composition ? p.constraints.length : 0, p.relations.length,
    p.batchSize, inputs.length, header, ...(composition?.shift ?? zero)]);
  data.set(p.bytecode, 10);
  let ptr = 10 + p.bytecode.length;
  if (composition) {
    let k = composition.start;
    for (const reg of p.constraints) {
      data[ptr++] = reg;
      data.set(composition.weights[k++]!, ptr);
      ptr += 4;
    }
    for (let j = 0; j < batches; j++, ptr += 4) data.set(composition.weights[k++]!, ptr);
  }
  for (const { id, multiplicity, values } of p.relations) {
    const e = elements.get(id);
    check(e && (e.padded ? e.powers.length >= values.length : e.powers.length === values.length),
      'unknown public relation or arity');
    data[ptr++] = multiplicity;
    data[ptr++] = values.length;
    data.set(minus(zero, e.z), ptr);
    ptr += 4;
    for (let j = 0; j < values.length; j++) {
      data[ptr++] = values[j]!;
      data.set(e.powers[j]!, ptr);
      ptr += 4;
    }
  }
  check(ptr === header, 'incorrect AIR header size');
  const source = composition ? inputs.concat(composition.lookup) : inputs;
  const prev = header + source.length * n;
  const out = composition ? prev + 4 * n : prev;
  // Each tile is contained in a coset with a single vanishing reciprocal.
  for (let i = 0; i < rows; i += n) {
    for (let k = 0; k < source.length; k++)
      data.set(source[k]!.subarray(i, i + n), header + k * n);
    if (composition && batches) packPrevious(data, prev, n, composition.lookup, i, n, height);
    kernel.run(composition ? composition.reciprocal(i) : 0);
    for (let k = 0; k < output.length; k++)
      output[k]!.set(data.subarray(out + k * n, out + (k + 1) * n), i);
  }
  return true;
}

// Return the unshifted lookup claim and replace the final four limbs with
// their inclusive circle-order scan. Stage fewer limbs for tall tables.
export function packedScan(log: number, columns: Uint32Array[]) {
  const scan = active?.scanRange;
  if (!scan || log < 12) return;
  const n = 2 ** log, lanes = n >= 16384 ? pool : undefined;
  // Small chunks improve cache locality on a single worker. More rows
  // per chunk keep the serial prefix of chunk totals short across workers.
  const chunkLog = lanes ? 8 : 4, groups = n >>> chunkLog;
  let width = 4;
  while (4 * (width * (n + groups) + 4) > maxBytes) width >>= 1;
  if (!width) return;
  const totals = width * n, shift = totals + width * groups;
  const arena = new Uint32Array(scratch(4 * (shift + 4)), base, shift + 4);
  const run = (offset: number) => {
    const args = [n, groups, base, base + 4 * totals, offset];
    if (lanes) lanes.dispatch('scanRange', width * groups, ...args);
    else scan(0, width * groups, ...args);
  };
  const claim: Q = [0, 0, 0, 0], factor = inv(n);
  for (let start = 0; start < 4; start += width) {
    for (let h = 0; h < width; h++) arena.set(columns[start + h]!, h * n);
    run(0);
    for (let h = 0; h < width; h++) {
      const at = totals + h * groups;
      let sum = 0;
      for (let j = 0; j < groups; j++) sum = addM31(sum, arena[at + j]!);
      claim[start + h] = sum;
      const delta = mulM31(sum, factor), step = mulM31(delta, 1 << chunkLog);
      arena[shift + h] = delta;
      // Convert the totals to exclusive carries in logical chunk order.
      let carry = 0;
      for (let j = 0; j < groups; j++) {
        const k = at + reverse(j, log - chunkLog), total = arena[k]!;
        arena[k] = carry;
        carry = addM31(carry, subM31(total, step));
      }
    }
    run(base + 4 * shift);
    for (let h = 0; h < width; h++)
      columns[start + h]!.set(arena.subarray(h * n, (h + 1) * n));
  }
  return claim;
}

// The final lookup tuple is a running sum. Its previous-row mask is a
// permutation of the expanded domain, shared by both packed evaluators.
function packPrevious(
  out: Uint32Array, offset: number, stride: number, columns: Uint32Array[],
  start: number, n: number, block: number,
) {
  const first = columns.length - 4;
  const even = previousIndex(start, block), odd = previousIndex(start + 1, block);
  // An aligned source tile means the carry stops above the tile bits.
  // The even and odd subsequences then each read a contiguous run of pairs.
  if (!(even & (n - 1)) && (odd & (n - 1)) === 1) {
    for (let h = 0; h < 4; h++) {
      const src = columns[first + h]!, at = offset + h * stride;
      for (let j = 0; j < n; j += 2) {
        out[at + j] = src[even + j]!;
        out[at + j + 1] = src[odd + j]!;
      }
    }
    return;
  }
  const x = columns[first]!, y = columns[first + 1]!;
  const z = columns[first + 2]!, w = columns[first + 3]!;
  for (let j = 0; j < n; j++) {
    const i = previousIndex(start + j, block);
    out[offset + j] = x[i]!;
    out[offset + stride + j] = y[i]!;
    out[offset + 2 * stride + j] = z[i]!;
    out[offset + 3 * stride + j] = w[i]!;
  }
}

// Multiplicity tables have affine denominators, so only their coefficients
// and input columns are needed, without the register file for the full AIR.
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
) {
  if (!active?.tableAir || p.log < 8) return false;
  const block = 2 ** p.log, n = Math.min(65536, block),
    batches = extra.length / 4,
    all = cols.concat(extra);
  const header =
    4 + coefficients.length * 4 * (1 + p.fixed) + 4 * batches + ('tableRange' in active ? 128 : 16);
  // Stagger wide column starts by one cache line. With a power-of-two
  // stride every simultaneous load would hit the same cache set.
  const stride = active.tableRange && n >= 8192 && all.length > 16 ? n + 16 : n;
  const end = header + stride * (all.length + 8);
  // Paired tables can fold their weights into three linear forms once.
  // See prepareTable in kernels/table.asc. Older bundles take the general path.
  const prepare = p.batchSize === 2 && !(coefficients.length % 4) ? active.prepareTable : undefined;
  const size = end + (prepare ? 32 * coefficients.length : 0);
  if (4 * size > maxBytes) return false;
  const buf = new Uint32Array(scratch(4 * size), base, size);
  buf.set(shift);
  let ptr = 4;
  for (const row of coefficients)
    for (const q of row) {
      buf.set(q, ptr);
      ptr += 4;
    }
  for (let j = 0; j < batches; j++) {
    buf.set(weights[start + j]!, ptr);
    ptr += 4;
  }
  const matrix = prepare?.(base, p.fixed, coefficients.length, base + 4 * end) ?? 0;
  for (let i = 0; i < 2 ** p.comp; i += n) {
    for (let k = 0; k < all.length; k++) buf.set(all[k]!.subarray(i, i + n), header + stride * k);
    const a = header + stride * all.length;
    packPrevious(buf, a, stride, extra, i, n, block);
    const args = [stride, p.fixed, coefficients.length, p.batchSize, base, inv(i)] as const;
    if (pool && active.tableRange && n >= 8192) pool.dispatch('tableRange', n, ...args, matrix);
    else if (active.tableRange && (matrix || stride !== n)) active.tableRange(0, n, ...args, matrix);
    else active.tableAir(...args);
    for (let h = 0; h < 4; h++) out[h]!.set(buf.subarray(a + (4 + h) * stride, a + (4 + h) * stride + n), i);
  }
  return true;
}

// Reserve the shared input/output and disjoint register files together.
// No other scratch user may run until this job finishes.
function airKernel(n: number, words: number, laneWords: number) {
  const evaluate = active?.airRange;
  if (!evaluate) return;
  const lanes = n >= 512 ? pool : undefined;
  const count = lanes?.count ?? 1;
  const size = words + count * laneWords;
  if (4 * size > maxBytes) return;
  const data = new Uint32Array(scratch(4 * size), base, size);
  return {
    data,
    run(scale: number) {
      const args = [n, base, base + 4 * words, 4 * laneWords, scale];
      if (lanes) lanes.dispatch('airRange', n, ...args);
      else evaluate(0, n, ...args);
      for (let i = 0; i < count; i++)
        if (data[words + i * laneWords]) throw Error('zero lookup denominator');
    },
  };
}
