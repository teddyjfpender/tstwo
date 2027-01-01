import { fillPedersen } from './pedersen';
import { Domain, SIGMA, Tree, type Rows, extend, run } from '@tstwo/core/protocol';
import keys from './protocol/keys.json';
export const ranges = [
  [6],
  [8],
  [11],
  [12],
  [18],
  [19],
  [4, 3],
  [4, 4],
  [5, 4],
  [9, 9],
  [7, 2, 5],
  [3, 6, 6, 3],
  [4, 4, 4, 4],
  [3, 3, 3, 3, 3],
];
// The public sequence and range-check tables select contiguous bits of
// the row index. Materialize each table with a single specialized loop,
// while retaining random access for sparse witness lookups.
interface PublicColumn {
  name: string;
  log: number;
  value: (i: number) => number;
  bits?: { mask: number; shift: number; xor?: boolean };
}

function bitColumn(name: string, log: number, width: number, shift: number): PublicColumn {
  const mask = (1 << width) - 1;
  return { name, log, bits: { mask, shift }, value: i => (i >>> shift) & mask };
}

export function publicValues({ log, value, bits }: PublicColumn) {
  const out = new Uint32Array(1 << log);
  if (!bits) {
    for (let i = 0; i < out.length; i++) out[i] = value(i);
  } else if (bits.xor) {
    const { shift, mask } = bits;
    for (let i = 0; i < out.length; i++) out[i] = (i >>> shift) ^ (i & mask);
  } else {
    const { shift, mask } = bits;
    for (let i = 0; i < out.length; i++) out[i] = (i >>> shift) & mask;
  }
  return out;
}

export function publicColumns(pedersen = false, points?: Uint32Array[]) {
  const cols: PublicColumn[] = [];
  for (let log = 4; log <= 24; log++) cols.push(bitColumn('seq_' + log, log, log, 0));
  for (const n of [4, 7, 8, 9, 10])
    cols.push(
      bitColumn('bitwise_xor_' + n + '_0', 2 * n, n, n),
      bitColumn('bitwise_xor_' + n + '_1', 2 * n, n, 0),
      {
        name: 'bitwise_xor_' + n + '_2',
        log: 2 * n,
        bits: { shift: n, mask: (1 << n) - 1, xor: true },
        value: i => (i >>> n) ^ (i & ((1 << n) - 1)),
      },
    );
  for (const r of ranges)
    if (r.length > 1)
      r.forEach((bits, k) => {
        const shift = r.slice(k + 1).reduce((a, b) => a + b, 0);
        cols.push(bitColumn('range_check_' + r.join('_') + '_column_' + k,
          r.reduce((a, b) => a + b), bits, shift));
      });
  for (let k = 0; k < 30; k++)
    cols.push({
      name: 'poseidon_round_keys_' + k,
      log: 6,
      value: (i) => keys[i < 35 ? i : 0]![k]!,
    });
  for (let k = 0; k < 16; k++)
    cols.push({ name: 'blake_sigma_' + k, log: 4, value: (i) => SIGMA[i < 10 ? i : 0]![k]! });
  if (pedersen)
    for (let k = 0; k < 56; k++)
      cols.push({ name: 'pedersen_points_' + k, log: 23, value: (i) => points![k]![i]! });
  return cols.sort((a, b) => b.log - a.log);
}
export function reader(cols: Uint32Array[]) {
  const r = new Uint32Array(cols.length);
  return (i: number) => {
    for (let j = 0; j < cols.length; j++) r[j] = cols[j]![i]!;
    return r;
  };
}
// Retain 64 MiB of digest levels instead of the full 2 GiB public tree.
export const keep = 20;
const pageLog = 17;
type Pages = Map<number, Uint32Array>;

export function publicRows(ext: Uint32Array[], pedersen = false, pages?: Pages) {
  const info = publicColumns(pedersen, []), rows: Rows = new Map();
  rows.columns = new Map();
  let offset = 0;
  for (const l of new Set(info.map(v => v.log))) {
    // The four largest levels contain just one sequence column each.
    // They are opened by row only, so never advertise a dense SIMD buffer.
    if (pages && l > 20) {
      const shift = l + 1 - pageLog, size = 2 ** shift, start = offset;
      const row = new Uint32Array(1);
      rows.set(l + 1, (i) => {
        const page = pages.get(i >>> shift);
        if (!page) throw Error('missing public page');
        row[0] = page[start + (i & (size - 1))]!;
        return row;
      });
      offset += size;
      continue;
    }
    const cols = ext.filter((_, i) => info[i]!.log === l);
    rows.columns.set(l + 1, cols);
    rows.set(l + 1, reader(cols));
  }
  return rows;
}
export type PointColumns = { raw: Uint32Array[]; polys: Uint32Array[]; ext: Uint32Array[] };
// A level-17 digest covers 256, 128, 64 and 32 extended sequence
// values at heights 25 through 22 respectively.
export const frontierBytes = 32 << pageLog;
export const pageBytes = 4 * (256 + 128 + 64 + 32);
export type PublicReader = (offset: number, bytes: number) => Promise<Uint8Array>;
export interface Preparation {
  readPublic?: PublicReader;
  /** Read the same archive synchronously for proveCairoStandalone. */
  readPublicSync?: (offset: number, bytes: number) => Uint8Array;
  /** Optional level 17 of the public commitment. The prover checks the canonical root. */
  frontier?: Uint8Array;
  pointColumns?: PointColumns;
  pedersen?: boolean;
  store?: (name: string, data: Uint8Array) => Uint8Array;
}
export function preprocess({
  pedersen = false,
  readPublic: asyncReader,
  readPublicSync,
  frontier,
  pointColumns,
  store = (_, v) => v,
}: Preparation = {}) {
  const readPublic = asyncReader ?? readPublicSync;
  if ((readPublic && pedersen) || (readPublicSync && (asyncReader || frontier)))
    throw Error('incompatible public data options');
  if (readPublicSync) frontier = readPublicSync(0, frontierBytes);
  if (readPublic && frontier?.length !== frontierBytes) throw Error('invalid public index');
  const save = (name: string, v: Uint32Array) => {
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    const b = store(name, bytes);
    return b === bytes ? v : new Uint32Array(b.buffer, b.byteOffset, v.length);
  };
  const points = pedersen
    ? (pointColumns?.raw ??
      Array.from({ length: 56 }, (_, i) => save('b' + i, new Uint32Array(2 ** 23))))
    : [];
  if (pedersen && !pointColumns) fillPedersen(points);
  const info = publicColumns(pedersen, points),
    polys: Uint32Array[] = [],
    ext: Uint32Array[] = [],
    rawColumns: Uint32Array[] = [];
  let d: Domain | undefined, e: Domain | undefined;
  for (const [i, col] of info.entries()) {
    const { name, log } = col;
    if (readPublic && log > 20) {
      polys.push(new Uint32Array());
      ext.push(new Uint32Array());
      rawColumns.push(new Uint32Array());
      continue;
    }
    if (pointColumns && name.startsWith('pedersen_points_')) {
      const j = Number(name.slice(16));
      polys.push(pointColumns.polys[j]!);
      ext.push(pointColumns.ext[j]!);
      continue;
    }
    if (d?.log !== log) {
      e = d?.log === log + 1 ? d : new Domain(log + 1);
      d = new Domain(log, readPublic ? e : undefined);
    }
    if (!readPublic) {
      const v = name.startsWith('pedersen_points_') ? points[Number(name.slice(16))]! : publicValues(col);
      // Keep the mapped path bounded to a single column at a time.
      const a = d.transform(v, true);
      polys.push(save('p' + i, a));
      ext.push(save('x' + i, e!.transform(a, false)));
      continue;
    }
    if (info[i + 1]?.log === log) continue;
    // Extend each distinct public column once at this height. XOR and
    // range-check tables use the same low/high index bits at logs 8 and 18.
    // Keep both entries in the commitment, in their original order.
    const columns: Uint32Array[] = [], positions: number[] = [];
    const slices = new Map<string, number>();
    const start = polys.length;
    for (let j = start; j <= i; j++) {
      const current = info[j]!, bits = current.bits;
      const key = bits && !bits.xor ? bits.shift + '/' + bits.mask : undefined;
      const pos = key ? slices.get(key) ?? columns.length : columns.length;
      if (pos === columns.length) {
        columns.push(publicValues(current));
        if (key) slices.set(key, pos);
      }
      rawColumns.push(columns[pos]!);
      positions.push(pos);
    }
    const group = run(extend({ columns, from: d, to: e! }));
    for (const [k, slot] of positions.entries()) {
      polys.push(save('p' + (start + k), group.coefficients[slot]!));
      ext.push(save('x' + (start + k), group.evals[slot]!));
    }
  }
  const pages: Pages | undefined = readPublic ? new Map() : undefined;
  const rows = publicRows(ext, pedersen, pages);
  const depth = frontier ? pageLog : keep;
  const roots = frontier ? Uint8Array.from(frontier) : new Uint8Array(32 * 2 ** depth);
  if (!frontier) Tree.fillFrontier(25, depth, rows, roots);
  const tree = Tree.fromFrontier(25, depth, rows, roots);
  const openPages = pages && readPublicSync ? (qs: number[], max: number) => {
    for (const index of pageIndices(qs, max)) {
      const bytes = readPublicSync(frontierBytes + index * pageBytes, pageBytes);
      authenticatePage(tree, rows, pages, index, bytes);
    }
  } : undefined;
  return {
    tree, polys, ext, pedersen, points,
    ...(pages ? { rows, pages, rawColumns, openPages } : {}),
  };
}

// Rebase one subtree to level zero so checking a page needs one digest
// of output, even when its index lies near the far end of the frontier.
function pageRoot(rows: Rows, index: number) {
  const local: Rows = new Map();
  for (const [log, read] of rows) {
    if (log < pageLog) continue;
    const level = log - pageLog, start = index * 2 ** level;
    local.set(level, i => read(start + i));
  }
  const digest = new Uint8Array(32);
  Tree.fillFrontier(25 - pageLog, 0, local, digest);
  return digest;
}

const pageIndices = (qs: number[], max: number) => [...new Set(qs.map(q => q >>> (max - pageLog)))];

function authenticatePage(tree: Tree, rows: Rows, pages: Pages, index: number, bytes: Uint8Array) {
  if (bytes.byteLength !== pageBytes) throw Error('invalid public page length');
  // Snapshot the reader's buffer before authentication and opening.
  pages.set(index, new Uint32Array(Uint8Array.from(bytes).buffer));
  const roots = tree.levels[pageLog]!;
  if (!pageRoot(rows, index).every((v, k) => v === roots[32 * index + k]))
    throw Error('incorrect public page');
}

export async function loadPages(
  { tree, rows, pages }: Pick<Preprocessing, 'tree' | 'rows' | 'pages'>,
  read: PublicReader,
  qs: number[],
  max: number,
) {
  if (!rows || !pages) throw Error('expected paged preprocessing');
  const indices = pageIndices(qs, max);
  pages.clear();
  try {
    for (let i = 0; i < indices.length; i += 32) {
      const batch = indices.slice(i, i + 32);
      // A caller can immediately retry or close the archive on failure.
      // Drain the batch even if a reader throws before returning a promise.
      const data = await Promise.allSettled(batch.map(async index => read(frontierBytes + index * pageBytes, pageBytes)));
      for (const result of data) if (result.status === 'rejected') throw result.reason;
      for (const [j, result] of data.entries()) {
        if (result.status === 'fulfilled') authenticatePage(tree, rows, pages, batch[j]!, result.value);
      }
    }
  } catch (e) {
    pages.clear();
    throw e;
  }
}
export type Preprocessing = ReturnType<typeof preprocess>;
