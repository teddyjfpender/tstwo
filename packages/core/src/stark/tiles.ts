import type { Arithmetic, Grind, SampleColumn } from './plan';
import { inv, type Domain, type Q } from './math';

export const enum Kernel {
  Tree, Transform, Air, Quotient, Fold, Scan, Previous, Sample, Sum, LocalTransform, Scatter, Grind, Constraints, Radix4,
}
export const enum ScanPhase { Dense, Prefix, Apply, Scatter, Sparse }
export const maxConstraintRegisters = 64;
export const fftTileLog = 10;
export const residentRows = 1 << 16;

// Short transforms return every coefficient and evaluation to the host.
// With SIMD available, require sixteen times as much work to justify that
// transfer. Rounding up keeps threshold=1 useful for device parity tests.
export function transformWork(rows: number, columns: number, simd: boolean) {
  const words = rows * columns;
  return simd && rows < residentRows ? Math.ceil(words / 16) : words;
}

// The optional fifth word selects a different kernel within one compute pass.
export type Pass = [number, number, number, number] | [number, number, number, number, Kernel];
// Source and destination starts are indexed in u32 words. A null input
// clears a sparse column in the shared device arena before scattering.
export type Copy = [column: Uint32Array, start: number, arenaOffset: number, words: number];
export type Input = Copy | [null, 0, number, number];
export type DispatchOptions = {
  previous?: Copy[];
  twiddles?: Copy[];
  zeroTail?: boolean;
  // Consecutive independent tiles share a staging buffer and one GPU fence.
  batch?: { target: Uint32Array; offset: number };
};
type Submit = (
  kind: Kernel,
  out: Uint32Array,
  input: Uint32Array,
  passes: Pass[],
  count: number,
  arena?: number,
  inputs?: Copy[],
  save?: Copy[],
  options?: DispatchOptions,
) => Promise<void>;

// A tiled output can be larger than any buffer on the device. The host
// reads a contiguous range per dispatch, so retain all results or none.
export function residentCopies(copies: Copy[], maxBufferSize: number) {
  return copies.every(([v]) => v.byteLength <= maxBufferSize) ? copies : [];
}

// One resident column fits a GPU buffer, but a CPU fallback may request
// dozens of columns at once. Bound each staging allocation independently.
export function* readbackBatches(
  cols: Uint32Array[],
  saved: ReadonlyMap<Uint32Array, { stride: number }>,
  maxBufferSize: number,
  open?: { qs: number[]; max: number },
) {
  let parts: [Uint32Array, number, number][] = [];
  let bytes = 0;
  for (const v of new Set(cols)) {
    const item = saved.get(v);
    if (!item) continue;
    // Six discarded levels cover 64 leaves. Ordinary columns open the
    // projected query only. Packed FRI columns also open sibling pairs
    // at shorter heights, which can require the adjacent subtree.
    const block = item.stride === 1 ? 64 : 128;
    const length = open ? Math.min(block * item.stride, v.length) : v.length;
    const shift = open ? open.max - Math.log2(v.length / item.stride) : 0;
    const offsets = open ? new Set(open.qs.map(i => ((i >>> shift) & -block) * item.stride)) : [0];
    if (length * 4 > maxBufferSize) throw Error('resident column exceeds device limit');
    for (const offset of offsets) {
      if (bytes + length * 4 > maxBufferSize) {
        yield { parts, bytes };
        parts = [];
        bytes = 0;
      }
      parts.push([v, offset, length]);
      bytes += length * 4;
    }
  }
  if (bytes) yield { parts, bytes };
}

// Pack twiddles in dispatch order, leaving gaps for cached GPU tables.
// The first and last global passes own prefix expansion and normalization.
export function transformPasses(
  passes: Pass[],
  words: Uint32Array,
  offset: number,
  domain: Domain,
  inverse: boolean,
  from?: Domain,
  cached?: (twiddles: Uint32Array, offset: number) => boolean,
) {
  const tables = inverse ? domain.backward : domain.forward;
  const levels = from?.log ?? domain.log;
  for (let i = 0; i < levels; i++) {
    const s = inverse ? i : levels - 1 - i;
    const twiddles = tables[s]!;
    if (!cached?.(twiddles, offset)) words.set(twiddles, offset);
    if (levels > fftTileLog && s < fftTileLog) {
      if (s === (inverse ? 0 : fftTileLog - 1))
        passes.push([domain.size, 0, offset, Number(inverse), Kernel.LocalTransform]);
    } else {
      const mode = inverse ? (i === levels - 1 ? inv(domain.size) : 1)
        : from && i === 0 ? 0xffffffff : 0;
      const previous = passes.at(-1);
      if (i && previous?.[4] === Kernel.Transform) {
        // Keep the original twiddle layout. Forward transforms expand
        // on the first stride and inverses normalize on the last stride.
        previous[1] = Math.min(previous[1], 2 ** s);
        if (inverse) previous[3] = mode;
        previous[4] = Kernel.Radix4;
      } else passes.push([domain.size, 2 ** s, offset, mode, Kernel.Transform]);
    }
    offset += twiddles.length;
  }
  return offset;
}

// Keep batches in canonical nonce order. Each size divides 2^32, so all
// lanes of a dispatch share a single high word.
export async function grindBatches(job: Grind, submit: Submit, highWords = 2 ** 32, n = job.n) {
  const digest = new Uint32Array(Uint8Array.from(job.digest).buffer);
  const hit = new Uint32Array(1);
  for (let hi = 0; hi < highWords; hi++)
    for (let lo = 0; lo < 2 ** 32; lo += n) {
      await submit(Kernel.Grind, hit, digest, [[n, hi, lo, 2 ** job.bits - 1]], 1);
      if (hit[0]) {
        job.nonce = (BigInt(hi) << 32n) + BigInt(lo + n - hit[0]);
        return true;
      }
    }
  throw Error('nonce exhausted');
}

// Columns sampled at one point share the same low tensor factor. Concatenate
// their device copies behind one copy of the basis and read one QM31 per block.
// The coefficient arrays on the host can be empty handles until decommitment.
export async function sampleResident(
  low: Q[],
  columns: SampleColumn[],
  limit: number,
  maxGroups: number,
  submit: Submit,
) {
  if (!columns.length) return;
  const width = low.length;
  const basis = new Uint32Array(4 * width);
  low.forEach((q, i) => basis.set(q, 4 * i));
  const capacity = Math.min(maxGroups, Math.floor((limit - basis.length) / width));
  if (capacity < 1) throw Error('insufficient space for a sample block');
  let column = 0, offset = 0;
  while (column < columns.length) {
    const copies: Copy[] = [];
    const destinations: Uint32Array[] = [];
    let blocks = 0;
    while (column < columns.length && blocks < capacity) {
      const entry = columns[column]!, { poly } = entry;
      if (!poly.length || poly.length % width) throw Error('incomplete sample block');
      const output = (entry.blocks ??= new Uint32Array(4 * (poly.length / width)));
      const take = Math.min(capacity - blocks, poly.length / width - offset);
      copies.push([poly, offset * width, basis.length + blocks * width, take * width]);
      destinations.push(output.subarray(4 * offset, 4 * (offset + take)));
      blocks += take;
      offset += take;
      if (offset * width === poly.length) {
        offset = 0;
        column++;
      }
    }
    const result = new Uint32Array(4 * blocks);
    await submit(Kernel.Sample, result, basis, [[blocks * 128, width, 0, 0]], 1, undefined, copies);
    let at = 0;
    for (const dst of destinations) {
      dst.set(result.subarray(at, at + dst.length));
      at += dst.length;
    }
  }
}

// Tile along rows, never across sample groups. Each tile is independent.
// Read back only the four output limbs and (for FRI) the opening frontier.
export async function compute(
  job: Arithmetic,
  limit: number,
  lowMemory: boolean,
  submit: Submit,
  resident?: (col: Uint32Array) => boolean,
) {
  if (job.kind === 'scan') {
    const n = job.n,
      blocks = n / 128;
    const words = 4 * (n + blocks);
    if (lowMemory || n < 128 || words > limit || blocks > 65535) return false;
    // The lookup builder already knows every affected row. Scatter the
    // four limbs together before performing the same circle-order scan.
    const rows = job.rows?.length && 5 * job.rows.length < 4 * n ? job.rows : undefined;
    const input = new Uint32Array(4 + (rows ? 5 * rows.length : 4 * n));
    input.set(job.shift);
    const passes: Pass[] = [];
    if (rows) {
      let at = 4;
      for (const row of rows) {
        input[at++] = row;
        for (const col of job.cols) input[at++] = col[row]!;
      }
      passes.push([rows.length, n, 0, ScanPhase.Scatter]);
    } else job.cols.forEach((col, h) => input.set(col, 4 + h * n));
    const output = new Uint32Array(4 * n);
    const log = Math.log2(n);
    passes.push([blocks, n, log, rows ? ScanPhase.Sparse : ScanPhase.Dense]);
    passes.push([1, n, log, ScanPhase.Prefix], [n, n, log, ScanPhase.Apply]);
    const columns = job.cols.map((_, h) => output.subarray(n * h, n * (h + 1)));
    await submit(
      Kernel.Scan,
      output,
      input,
      passes,
      1,
      4 * words,
      [],
      columns.map((v, h): Copy => [v, 0, h * n, n]),
    );
    job.out.push(...columns);
    return true;
  }
  const header: number[] = [];
  let width: number;
  switch (job.kind) {
    case 'air':
      if ('bytecode' in job) {
        if (job.bytecode.length > 3 * maxConstraintRegisters) return false;
        header.push(0, ...job.bytecode);
        job.constraints.forEach((reg, i) => header.push(reg, ...job.weights[i]!));
        width = job.cols.length;
        break;
      }
      header.push(...job.shift, 0);
      for (const row of job.coefficients) for (const q of row) header.push(...q);
      for (const w of job.weights) header.push(...w);
      width = job.cols.length + 4;
      break;
    case 'quotient':
      for (const g of job.groups) {
        header.push(...g.x, ...g.y, ...g.slope, ...g.intercept, ...g.power, g.cols.length);
        g.cols.forEach((col, i) => header.push(...g.weights[i]!, col));
      }
      width = job.cols.length + 3 / 4;
      break;
    case 'fold':
      header.push(...job.alpha, ...job.alpha2);
      // Each present source needs two QM31 rows and one twiddle. Missing
      // layers require no storage, writes or zero padding.
      width = 9 * (Number(!!job.line.length) + Number(!!job.circle.length));
  }
  let n = Math.min(job.n, lowMemory ? 16384 : 1048576, job.kind === 'air' ? job.block : job.n);
  while (n >= 128 && (header.length + n * width > limit || 20 * n > limit)) n /= 2;
  if (n < 128) return false;
  // Fully resident AIR and quotient columns need no host backing store.
  // Quotients may still upload their two compact twiddle tables.
  const residentColumns = job.kind !== 'fold' && resident && job.cols.every(resident);
  const hostWidth = residentColumns ? (job.kind === 'air' ? 0 : 3 / 4) : width;
  const input = new Uint32Array(header.length + n * hostWidth);
  input.set(header);
  const output = new Uint32Array(n * (job.kind === 'fold' ? 4.125 : 4));
  // A resident quotient returns one denominator flag per tile. A resident
  // fold returns the Merkle frontier. Each fits in the full output's budget.
  const flags = job.kind === 'quotient' && n < job.n && !lowMemory
    ? new Uint32Array(job.n / n) : undefined;
  const frontier = job.kind === 'fold' && n < job.n && !lowMemory && !(job.frontier.byteOffset % 4)
    ? new Uint32Array(job.frontier.buffer, job.frontier.byteOffset, job.n / 8) : undefined;
  for (let start = 0; start < job.n; start += n) {
    const inputs: Copy[] = [];
    let at = header.length;
    const put = (v: Uint32Array, stride = 1) => {
      if (resident?.(v)) inputs.push([v, start * stride, at, n * stride]);
      else input.set(v.subarray(start * stride, (start + n) * stride), at);
      at += n * stride;
    };
    switch (job.kind) {
      case 'air': {
        for (const col of job.cols) put(col);
        const previous: Copy[] = [];
        let pass: Pass;
        if ('bytecode' in job) {
          input[0] = job.inverse(start);
          pass = [n, job.bytecode.length + 1, header.length, 0, Kernel.Constraints];
        } else {
          input[4] = job.inverse(start);
          pass = [n, job.fixed, job.coefficients.length, job.step];
          for (const [h, col] of job.cols.slice(-4).entries()) {
            if (resident?.(col)) {
              if (job.n !== job.block * 2) return false;
              previous.push([col, start, at + n * h, n]);
            } else for (let i = 0; i < n; i++) input[at + n * h + i] = col[job.previous(start + i)]!;
          }
        }
        await submit(
          Kernel.Air,
          output,
          input,
          [pass],
          1,
          undefined,
          inputs,
          job.out.map((v, h): Copy => [v, start, h * n, n]),
          { previous },
        );
        if (!resident?.(job.out[0]!))
          job.out.forEach((col, h) => col.set(output.subarray(n * h, n * (h + 1)), start));
        break;
      }
      case 'quotient': {
        put(job.xTwiddles, 1 / 4);
        put(job.yTwiddles, 1 / 2);
        for (const col of job.cols) put(col);
        await submit(
          Kernel.Quotient,
          output,
          input,
          [[n, job.groups.length, header.length, 0]],
          1,
          output.byteLength + 4,
          inputs,
          [[job.out, 4 * start, 0, 4 * n]],
          { batch: flags && { target: flags, offset: start / n } },
        );
        if (resident?.(job.out)) break;
        for (let k = 0; k < output.length; k += 4)
          if (output[k] === 2147483647) throw Error('zero denominator');
        job.out.set(output, 4 * start);
        break;
      }
      case 'fold': {
        if (job.line.length) {
          put(job.line, 8);
          put(job.x);
        }
        if (job.circle.length) {
          put(job.circle, 8);
          put(job.y);
        }
        const passes: Pass[] = [[n, +!!job.line.length, +job.hasCircle, +!!job.circle.length]];
        for (let k = 0; k < 7; k++)
          passes.push([n >> k, k ? 0 : 4, k ? 16 : 0, 0x80000000 + 4 * n - n / 8, Kernel.Tree]);
        await submit(Kernel.Fold, output, input, passes, 1, 20 * n * 4, inputs,
          [[job.out, 4 * start, 0, 4 * n]], { batch: frontier && { target: frontier, offset: start / 8 } });
        if (!resident?.(job.out)) job.out.set(output.subarray(0, 4 * n), 4 * start);
        else if (frontier) break;
        job.frontier.set(new Uint8Array(output.buffer, 16 * n, n / 2), start / 2);
        break;
      }
    }
  }
  return true;
}
