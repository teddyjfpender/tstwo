import { test, expect } from 'bun:test';
import { Blake2sChannel } from '../core/src/channel/blake2';
import { compile, type Row } from '../core/src/stark/air';
import { proveFri, type FriColumn } from '../core/src/stark/fri';
import { drawRelations, interaction, isMultiplicityTable } from '../core/src/stark/logup';
import { Domain, randomPoint, zero, type Q } from '../core/src/stark/math';
import { quotients } from '../core/src/stark/quotients';

test('zero-only heights and packed FRI match dense folding, including an intermediate zero', () => {
  const config = { powBits: 3, queries: 11, logBlowup: 1, logLast: 0 };
  const run = (sparse: boolean) => {
    const cols = new Map<number, FriColumn>();
    for (const l of [16, 15, 14, 13, 11]) {
      const active = l === 14 || l === 11;
      const q: Q = active ? [3, 4, 5, 6] : zero;
      const v = Array<Q>(2 ** l).fill(q);
      cols.set(l, sparse ? (active ? Uint32Array.from(v.flat()) : []) : v);
    }
    return proveFri(Blake2sChannel.create(), config, cols, (l) => new Domain(l));
  };
  expect(run(true)).toEqual(run(false));
});

test('packed quotient groups match independent single-row evaluations', () => {
  const d = new Domain(10),
    sources = [d.x, d.y, d.x];
  const masks = [[0, 1], [1], [0]];
  const values: Q[][] = [
    [
      [1, 2, 3, 4],
      [3, 4, 5, 6],
    ],
    [[5, 6, 7, 8]],
    [[1, 0, 2, 7]],
  ];
  const points = new Map([
    [0, randomPoint([1, 2, 3, 4])],
    [1, randomPoint([7, 1, 2, 3])],
  ]);
  const random: Q = [7, 8, 9, 10],
    row = (i: number) => sources.map((col) => col[i]!);
  const packed = new Uint32Array(4 * d.x.length);
  const plain = quotients(values, masks, points, random, d.x, d.y, row, packed, sources);
  if (plain.length) packed.set(plain.flat());
  const expected = Array.from(
    d.x,
    (_, i) =>
      quotients(values, masks, points, random, d.x.subarray(i, i + 1), d.y.subarray(i, i + 1), () =>
        row(i),
      )[0]!,
  );
  expect(packed).toEqual(Uint32Array.from(expected.flat()));
});

test('sparse multiplicities preserve paired and unpaired prefix sums', () => {
  for (const batch of [1, 2] as const) {
    const make = (generic: boolean) =>
      compile({
        logSize: () => 9,
        maxConstraintLogDegreeBound: () => 10,
        lookupBatchSize: batch,
        evaluate(row: Row) {
          const i = row.preprocessed('i');
          for (let j = 0; j < 3; j++)
            row.addRelation('table', [i.add(row.constant(j))], row.constant(0).sub(row.nextTraceMask()));
          if (generic) row.addConstraint(row.constant(0));
        },
      });
    const a = make(false),
      b = make(true),
      el = drawRelations(Blake2sChannel.create(), [a]);
    const cols = Array.from({ length: 4 }, (_, j) =>
      Uint32Array.from({ length: 512 }, (_, i) => (j === 0 ? i : i % 37 === j ? i + 2 : 0)),
    );
    expect(isMultiplicityTable(a)).toBe(true);
    expect(isMultiplicityTable(b)).toBe(false);
    expect(interaction(a, el, cols)).toEqual(interaction(b, el, cols));
  }
});
