import { expect, test } from 'bun:test';
import { P } from '../../src/fields/m31';
import { extendByHeight, traceCommitment } from '../../src/stark/commitment';
import { rowsBySize } from '../../src/stark/layout';
import { Domain } from '../../src/stark/math';
import { Tree } from '../../src/stark/merkle';
import { execute } from '../../src/stark/plan';
import { prove } from '../../src/stark';

test('nonadjacent trace columns share a transform without changing commitment order', () => {
  const cols = [5, 7, 4, 5, 7, 7, 4].map((log, idx) => ({ log, idx, tree: 1, mask: [0] }));
  const values: Uint32Array[] = cols.map(({ log, idx }) =>
    Uint32Array.from({ length: 2 ** log }, (_, i) => (idx + 1) * i + 1));
  for (const blowup of [1, 3]) {
    const plan = extendByHeight(cols, values, blowup, log => new Domain(log));
    const batches = [];
    let step = plan.next();
    while (!step.done) {
      const job = step.value;
      if (job.kind !== 'transform') throw Error('expected transform');
      batches.push(job.args.columns.map(col => values.indexOf(col)));
      step = plan.next(execute(job));
    }
    expect(batches).toEqual([[1, 4, 5], [0, 3], [2, 6]]);
    const coefficients = cols.map(({ idx, log }) => new Domain(log).transform(values[idx]!, true));
    const evals = cols.map(({ idx, log }) => new Domain(log + blowup).transform(coefficients[idx]!, false));
    expect(step.value).toEqual({ coefficients, evals });
    expect(traceCommitment(values, blowup)).toEqual(new Tree(7 + blowup, rowsBySize(cols, evals, blowup)).root);
  }
  values[6]![15] = P;
  expect(() => extendByHeight(cols, values, 1, log => new Domain(log)).next()).toThrow('noncanonical trace');
  values[6] = new Uint32Array(8);
  expect(() => extendByHeight(cols, values, 1, log => new Domain(log), 'interaction').next())
    .toThrow('trace length mismatch');
});

test('only a frontend can supply counter indices and every listed value must be canonical', () => {
  const trace = new Uint32Array(32);
  trace[2] = 1;
  trace[31] = P - 1;
  const cols = [{ log: 5, idx: 0, tree: 1, mask: [0] }];
  const start = (rows: number[]) =>
    extendByHeight(cols, [trace], 1, log => new Domain(log), 'trace', new WeakMap([[trace, rows]])).next();
  expect(start([2, 31]).done).toBe(false);
  for (const rows of [[-1], [32], [2.5], [1], [2, 2], [31, 2]])
    expect(() => start(rows)).toThrow('invalid sparse trace index');
  trace[31] = P;
  expect(() => start([2, 31])).toThrow('noncanonical trace');
  // A high-level caller cannot hide the invalid last row in an options bag.
  const config = {
    queries: 1, logLast: 0, logBlowup: 1, powBits: 0, sparse: new WeakMap([[trace, [2]]]),
  };
  expect(() => prove({
    logSize: () => 5,
    maxConstraintLogDegreeBound: () => 6,
    evaluate(row) {
      const x = row.nextTraceMask();
      row.addRelation('t', [x], x);
    },
  }, [trace], config)).toThrow('noncanonical trace');
});
