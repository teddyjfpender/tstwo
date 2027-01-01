import { hashOp } from './kernel-ops';
import { active, base, maxBytes, pool, scratch } from './kernel-runtime';
import type { Rows } from './merkle';

// A worker wake-up can dominate a short final level. Measure the
// work in BLAKE2s blocks, since a wide mixed-height row needs several.
const parallelBlocks = 4096;
const minColumnRows = 1024;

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
  if (!Number.isSafeInteger(n) || n <= 0 || n % 4 || !Number.isSafeInteger(w) || w <= 0 ||
      len > input.byteLength || n * 32 > output.byteLength) throw Error('invalid packed hash batch');
  const op = hashOp(w) ?? 'hashRows', kernel = active?.[op];
  if (!kernel) throw Error('unsupported packed hash width');
  const buf = scratch(len + n * 32);
  new Uint8Array(buf, base, len).set(input.subarray(0, len));
  kernel(base, base + len, n, w);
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
export function fastLevel(
  n: number,
  width: number,
  children?: Uint8Array,
  row?: (i: number) => ArrayLike<number>,
  target?: Uint8Array,
): Uint8Array | undefined {
  if (!active || n < 4 || n % 4) return;
  const w = children ? 16 + width : width;
  if (!w) return;
  const op = hashOp(w) ?? 'hashRows';
  const kernel = active[op];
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
  // Fit the packed rows and all output digests together, even for
  // wide AIRs with hundreds of columns. Each tile ends on a SIMD row.
  const tile = Math.min(262144, Math.floor(maxBytes / (16 * (w + 8))) * 4);
  if (!tile) return;
  if (n > tile) {
    const out = new Uint8Array(32 * n);
    for (let i = 0; i < n; i += tile) {
      const m = Math.min(tile, n - i);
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
  const buf = scratch(len + 32 * n);
  packRows(n, w, width, new Uint8Array(buf, base, len), children, row);
  if (pool && n * Math.ceil(w / 16) >= parallelBlocks && n % (4 * pool.count) === 0)
    pool.dispatch(op, n, base, base + len, w);
  else kernel(base, base + len, n, w);
  const view = new Uint8Array(buf, base + len, 32 * n);
  if (target) {
    target.set(view);
    return target;
  }
  return view.slice();
}

type Level = { columns: Uint32Array[]; packed: boolean; width: number };

function level(n: number, columns: Uint32Array[]): Level | undefined {
  // FRI packs four consecutive words of one QM31 value into each row.
  const packed = columns.length === 1 && columns[0]!.length === 4 * n;
  if (!packed && columns.some(c => c.length !== n)) return;
  return { columns, packed, width: packed ? 4 : columns.length };
}

// Build one or more levels without copying intermediate hashes out of
// WASM. Only immutable column data and the retained frontier cross the
// boundary. A leading uniform child is the repeated zero-column FRI prefix.
function tiledTree(n: number, levels: Level[], child?: Uint8Array) {
  const wasm = active;
  if (!wasm?.treeRange || hashBatch || n < minColumnRows) return;
  const uniform = child?.length === 32;
  if (uniform && !levels[0]!.packed) return;
  if (child && !uniform && child.length !== 64 * n) return;
  const count = pool?.count ?? 1, reduction = 2 ** (levels.length - 1);
  let maxWidth = 0, words = 0;
  for (const [i, { width }] of levels.entries()) {
    const w = width + (i || child ? 16 : 0);
    const op = hashOp(w) ?? 'hashRows';
    if (!w || !wasm[op]) return;
    maxWidth = Math.max(maxWidth, w);
    words += width / 2 ** i;
  }

  // Only the retained frontier leaves scratch. Earlier treeRange kernels
  // took two additional arguments for a private interleaving workspace.
  const header = 2 * levels.length;
  const laneWords = wasm.treeRange.length === 9 ? 0 : 128 * maxWidth;
  const hashWords = 16 - 8 / reduction;
  // Stagger wide columns to avoid mapping every load to the same
  // cache set. Each level halves the stride. Keep even the narrowest
  // one aligned to four words while hashing exactly the requested rows.
  const padding = words >= 16 ? Math.max(32, 4 * reduction) : 0;
  const fixed = header + (uniform ? 8 : 0) + count * laneWords + padding * (words + hashWords);
  const perRow = words + (child && !uniform ? 16 : 0) + hashWords;
  let tile = Math.min(n, 262144);
  while (4 * (fixed + tile * perRow) > maxBytes && tile >= minColumnRows) tile /= 2;
  if (tile < minColumnRows || n % tile || tile % (4 * count * reduction)) return;
  const memory = scratch(4 * (fixed + tile * perRow));
  const pairs = base + 4 * header;
  const src = pairs + (child ? uniform ? 32 : tile * 64 : 0);
  const capacity = tile + padding;
  const dst = src + 4 * capacity * words;
  const tiles = dst + 4 * hashWords * capacity;
  const spec = new Uint32Array(memory, base, header);
  for (const [i, { width, packed }] of levels.entries()) spec.set([width, Number(packed)], 2 * i);
  const digests = new Uint8Array(memory, pairs, src - pairs);
  if (uniform) digests.set(child);
  const input = new Uint32Array(memory, src, capacity * words);
  const output = new Uint8Array(memory, tiles - 32 * capacity / reduction, 32 * tile / reduction);
  const result = new Uint8Array(32 * n / reduction);
  const args = [capacity, base, levels.length, src, child ? pairs : 0, Number(uniform), dst, tiles, 4 * laneWords];
  for (let start = 0; start < n; start += tile) {
    if (child && !uniform) digests.set(child.subarray(64 * start, 64 * (start + tile)));
    let pos = 0;
    for (const [i, { columns, packed }] of levels.entries()) {
      const stride = (packed ? 4 : 1) / 2 ** i;
      for (const col of columns) {
        input.set(col.subarray(start * stride, (start + tile) * stride), pos);
        pos += capacity * stride;
      }
    }
    if (pool && tile * Math.ceil(maxWidth / 16) >= parallelBlocks) pool.dispatch('treeRange', tile, ...args);
    else wasm.treeRange(0, tile, ...args);
    result.set(output, 32 * start / reduction);
  }
  return result;
}

export function columnLeaves(n: number, cols: Uint32Array[], child?: Uint8Array) {
  if (!cols.length || n < minColumnRows) return;
  const leaf = level(n, cols);
  return leaf && tiledTree(n, [leaf], child);
}

export function columnFrontier(dense: number, keep: number, rows: Rows, child?: Uint8Array) {
  if (!active?.treeRange || !rows.columns || dense < keep) return;
  const levels: Level[] = [];
  for (let l = dense; l >= keep; l--) {
    const cols = rows.columns.get(l);
    if (!cols && rows.has(l)) return;
    const part = level(2 ** l, cols ?? []);
    if (!part) return;
    levels.push(part);
  }
  return tiledTree(2 ** dense, levels, child);
}
