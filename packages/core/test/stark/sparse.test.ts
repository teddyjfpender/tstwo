import { expect, test } from 'bun:test';
import { Blake2sChannel } from '../../src/channel/blake2';
import { extendColumns } from '../../src/stark/packed-domain';
import { usingKernels } from '../../src/stark/kernel-runtime';
import { Domain } from '../../src/stark/math';
import { P } from '../../src/fields/m31';
import { compile, type Air } from '../../src/stark/air';
import { batchPlan } from '../../src/stark';
import { drawRelations, interaction, interactionPlan } from '../../src/stark/logup';
import { run, type SparseColumns } from '../../src/stark/plan';

const log = 14, n = 2 ** log;
const air: Air = {
  logSize: () => log,
  maxConstraintLogDegreeBound: () => log + 1,
  evaluate(row) {
    for (let i = 0; i < 3; i++) {
      const x = row.nextTraceMask();
      row.addRelation('values', [x], x);
    }
  },
};
function start(trace: Uint32Array[]) {
  const step = batchPlan([air], trace, { logLast: 0, logBlowup: 1, queries: 3, powBits: 0 }).next();
  if (step.done || step.value.kind !== 'transform') throw Error('missing trace transform');
  return step.value.args.sparse!;
}

test('sparse trace detection always validates the full input, even after the density cutoff', () => {
  const empty = new Uint32Array(n), sparse = empty.slice(), dense = empty.slice();
  sparse[0] = P - 1;
  sparse[n - 1] = 7;
  dense.fill(1, 0, n / 64 + 1);
  const cols = [empty, sparse, dense];
  const index = start(cols);
  expect(index.get(empty)).toEqual([]);
  expect(index.get(sparse)).toEqual([0, n - 1]);
  expect(index.has(dense)).toBe(false);
  for (const col of cols) {
    const last = col[n - 1]!;
    for (const bad of [P, 0xffffffff]) {
      col[n - 1] = bad;
      expect(() => start(cols)).toThrow('noncanonical trace');
    }
    col[n - 1] = last;
  }
  expect(() => start([empty.subarray(1), sparse, dense])).toThrow('trace length mismatch');
  expect(() => compile({ ...air, lookupBatchSize: 0 as 1 })).toThrow('invalid lookup batch size');
});

function positions(v: Uint32Array) {
  const indices: number[] = [];
  for (let i = 0; i < v.length; i++) if (v[i]) indices.push(i);
  return indices;
}

test('a sparse scan reports the union of all occupied rows exactly once', () => {
  for (const count of [1, 2, 5]) {
    const p = compile({
      ...air,
      evaluate(row) {
        const seq = row.preprocessed('seq');
        for (let i = 0; i < count; i++)
          row.addRelation('t', [seq], row.constant(0).sub(row.nextTraceMask()));
      },
    });
    const el = drawRelations(Blake2sChannel.create(), [p]);
    const seq = Uint32Array.from({ length: n }, (_, i) => i);
    const sparse: SparseColumns = new WeakMap();
    const trace = Array.from({ length: count }, (_, i) => {
      const v = new Uint32Array(n);
      v[1] = i === 1 ? P - 4 : 4;
      v[n - i - 1] = i + 1;
      sparse.set(v, positions(v));
      return v;
    });
    const plan = interactionPlan(p, el, [seq, ...trace], sparse);
    const step = plan.next();
    if (step.done || step.value.kind !== 'scan') throw Error('missing scan job');
    expect(step.value.rows).toEqual([1, ...trace.map((_, i) => n - i - 1)]);
    expect(plan.next(false).value).toEqual(interaction(p, el, [seq, ...trace]));
  }
});

test('multiplicity snapshots preserve empty, overlapping, cancelling and dense rows', () => {
  for (const lookupBatchSize of [1, 2] as const) {
    const p = compile({
      ...air, lookupBatchSize,
      evaluate(row) {
        const seq = row.preprocessed('seq');
        for (let i = 0; i < 5; i++)
          row.addRelation('t', [seq], row.constant(0).sub(row.nextTraceMask()));
      },
    });
    const el = drawRelations(Blake2sChannel.create(), [p]);
    const seq = Uint32Array.from({ length: n }, (_, i) => i);
    const trace = Array.from({ length: 5 }, () => new Uint32Array(n));
    for (const kind of ['empty', 'sparse', 'dense']) {
      if (kind === 'sparse') {
        trace[0]![0] = trace[0]![n - 1] = 9;
        trace[1]![0] = P - 9;
        trace[2]![n - 1] = P - 9;
        trace[3]![7] = trace[4]![8] = 4;
      } else if (kind === 'dense') trace[2]!.fill(2, 0, 300);
      const sparse: SparseColumns = new WeakMap();
      for (const c of trace) if (kind !== 'dense' || c !== trace[2]) sparse.set(c, positions(c));
      const columns = [seq, ...trace];
      const result = run(interactionPlan(p, el, columns, sparse));
      expect(result).toEqual(interaction(p, el, columns));
      const tracked = kind === 'empty' ? result.columns.length
        : kind === 'sparse' ? result.columns.length - 4 : 4 * (2 / lookupBatchSize);
      for (const c of result.columns.slice(0, tracked)) expect(sparse.get(c)).toEqual(positions(c));
      for (const c of result.columns.slice(tracked)) expect(sparse.has(c)).toBe(false);
    }
  }
});

test.skipIf(!usingKernels())('indexed extension clears stale scratch and preserves dense siblings', () => {
  const from = new Domain(16), to = new Domain(17);
  const dense = Uint32Array.from({ length: from.size }, (_, i) => i + 11);
  const empty = new Uint32Array(from.size), sparse = empty.slice();
  sparse[0] = sparse[123] = sparse[from.size - 1] = P - 1;
  const columns = [dense, sparse, empty, dense];
  const expected = extendColumns({ columns, from, to })!;
  const rows: SparseColumns = new WeakMap([[empty, []], [sparse, positions(sparse)]]);
  expect(extendColumns({ columns, from, to, sparse: rows })).toEqual(expected);
});
