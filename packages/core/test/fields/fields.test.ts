import { expect, test } from 'bun:test';
import { M31, CM31, QM31, P, FieldUtils, TestUtils, batchInverse, batchInverseInPlace,
  batchInverseChunked, type FieldExpOps } from '../../index';

function check<T extends FieldExpOps<T>>(input: T[]) {
  const expected = input.map(x => x.inverse());
  expect(batchInverse(input)).toEqual(expected);
  const alias = [...input];
  batchInverseInPlace(alias, alias);
  expect(alias).toEqual(expected);
  for (const chunk of [1, 4, 11]) {
    const dst = [...input];
    batchInverseChunked(dst, dst, chunk);
    expect(dst).toEqual(expected);
  }
}

test('batch inversion agrees with scalar inverses including aliased storage and partial chunks', () => {
  const base = [1, P - 1, 3, 4, 5, 6, 7, 8, 9].map(n => M31.from(n));
  for (const n of [0, 1, 4, 8, 9]) {
    const xs = base.slice(0, n);
    check(xs);
    check(xs.map(x => CM31.from_m31(x, x.square())));
    check(xs.map(x => QM31.from_m31(x, x.square(), x.neg(), M31.one())));
  }
  expect(() => batchInverse([M31.zero()])).toThrow();
  expect(() => batchInverseInPlace(base, [])).toThrow('too small');
  expect(() => batchInverseChunked(base, [], 1)).toThrow('too small');
  for (const n of [0, -1, 1.5, Infinity])
    expect(() => batchInverseChunked(base, base, n)).toThrow('chunk size');
  expect(TestUtils.testBatchInverse(base)).toBeTrue();
  expect(TestUtils.testBatchInverseChunked(base, 4)).toBeTrue();
  expect(FieldUtils.uninitVec(3)).toHaveLength(3);
  for (const Type of [Uint8Array, Uint32Array])
    expect(FieldUtils.typedArrayToArray(Type.of(3, 7), n => n * 2)).toEqual([6, 14]);
});
