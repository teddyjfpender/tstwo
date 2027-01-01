import { P } from '../fields/m31';
import { provingDomain } from './domains';
import { rowsBySize, type Col } from './layout';
import { check, type Domain } from './math';
import { Tree, type HashKind } from './merkle';
import { extend, run, type Extended, type Plan, type SparseColumns } from './plan';

// Collect nonzero row numbers while validating large witness columns.
// Stop recording dense columns early, but always check every input word.
function validate(v: Uint32Array, log: number, sparse?: SparseColumns) {
  check(v instanceof Uint32Array && v.length === 2 ** log, 'trace length mismatch');
  let i = 0;
  if (sparse && log >= 14) {
    const indices: number[] = [];
    const limit = Math.min(4096, v.length >>> 6);
    // Large trace lengths are multiples of eight. Check whole zero
    // groups first, then inspect each occupied group in row order.
    for (; i < v.length; i += 8) {
      if (!(v[i]! | v[i + 1]! | v[i + 2]! | v[i + 3]! |
            v[i + 4]! | v[i + 5]! | v[i + 6]! | v[i + 7]!)) continue;
      for (let j = i; j < i + 8; j++) {
        const x = v[j]!;
        if (x >= P) throw Error('noncanonical trace');
        if (x) indices.push(j);
      }
      if (indices.length > limit) {
        i += 8;
        break;
      }
    }
    if (indices.length <= limit) sparse.set(v, indices);
  }
  for (; i < v.length; i++) if (v[i]! >= P) throw Error('noncanonical trace');
}

/** The transform order is independent of the transcript. Batch columns of
 * equal height, then restore their original indices before commitment. */
export function* extendByHeight(
  cols: Col[],
  values: readonly Uint32Array[],
  blowup: number,
  domain: (log: number) => Domain,
  source: 'trace' | 'interaction' | 'coefficients' = 'trace',
  sparse?: SparseColumns,
): Plan<Extended> {
  check(cols.length === values.length, 'trace width mismatch');
  const groups = new Map<number, number[]>();
  for (const { log, idx } of cols) {
    const v = values[idx]!;
    if (source === 'interaction') {
      // LogUp creates these field elements internally. For a device scan
      // the host view is only a placeholder until opening, so a full
      // validation pass would just read zeroes from unmaterialized pages.
      check(v instanceof Uint32Array && v.length === 2 ** log, 'trace length mismatch');
    } else if (source === 'trace') {
      const positions = sparse?.get(v);
      if (positions) {
        // Only frontend-created counters have this index on entry.
        // Public proveBatch inputs take the full scan.
        check(v instanceof Uint32Array && v.length === 2 ** log, 'trace length mismatch');
        let previous = -1;
        for (const row of positions) {
          check(Number.isSafeInteger(row) && row > previous && row < v.length && v[row]! > 0,
            'invalid sparse trace index');
          check(v[row]! < P, 'noncanonical trace');
          previous = row;
        }
      } else validate(v, log, sparse);
    }
    if (!groups.has(log)) groups.set(log, []);
    groups.get(log)!.push(idx);
  }
  const coefficients = new Array<Uint32Array>(cols.length);
  const evals = new Array<Uint32Array>(cols.length);
  // Submit large transforms first so CPU work on short columns can overlap.
  for (const log of [...groups.keys()].sort((a, b) => b - a)) {
    const indices = groups.get(log)!;
    const part = yield* extend({
      columns: indices.map(i => values[i]!),
      to: domain(log + blowup),
      from: source === 'coefficients' ? undefined : domain(log),
      sparse,
    });
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k]!;
      coefficients[i] = part.coefficients[k]!;
      evals[i] = part.evals[k]!;
    }
  }
  return { coefficients, evals };
}

/** Commit trace columns of possibly different heights in their original order. */
export function traceCommitment(
  trace: readonly Uint32Array[],
  logBlowup: number,
  hash?: HashKind,
): Uint8Array {
  check(
    trace.length && Number.isInteger(logBlowup) && logBlowup >= 1 && logBlowup <= 16,
    'invalid trace domain',
  );
  const cols = trace.map((v, idx) => {
    const log = Math.log2(v.length);
    check(Number.isInteger(log) && log >= 2 && log + logBlowup <= 30, 'invalid trace domain');
    return { log, tree: 1, idx, mask: [0] };
  });
  const { evals } = run(extendByHeight(cols, trace, logBlowup, provingDomain));
  const rows = rowsBySize(cols, evals, logBlowup);
  return Tree.commit(Math.max(...rows.keys()), rows, hash).root;
}
