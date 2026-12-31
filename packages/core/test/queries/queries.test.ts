import { expect, test } from 'bun:test';
import { Queries, QueryUtils, UPPER_BOUND_QUERY_BYTES } from '../../src/queries';
import { Blake2sChannel } from '../../src/channel/blake2';

test('query factories reject invalid domains, positions, channels and folds', () => {
  expect(UPPER_BOUND_QUERY_BYTES).toBe(4);
  expect(() => Reflect.construct(Queries, [])).toThrow('private');
  for (const n of [-1, 0.5, Infinity, NaN]) {
    expect(() => Queries.fromPositions([], n)).toThrow(TypeError);
    expect(() => Queries.generate(Blake2sChannel.create(), 4, n)).toThrow(TypeError);
    expect(() => Queries.fromPositions([n], 3)).toThrow(TypeError);
    expect(() => Queries.fromPositions([], 3).fold(n)).toThrow(TypeError);
  }
  expect(() => Queries.fromPositions([], 32)).toThrow(TypeError);
  expect(() => Queries.fromPositions([16], 4)).toThrow('Invalid position');
  expect(() => Queries.fromPositions([2, 1], 4)).toThrow('sorted');
  expect(() => Queries.fromPositions([], 4).fold(5)).toThrow('too large');
  expect(() => Queries.generate({draw_random_bytes: () => new Uint8Array(3)}, 1, 1)).toThrow();
  for (const c of [null, {}, {draw_random_bytes: 0}])
    expect(() => QueryUtils.validateQueryChannel(c)).toThrow(TypeError);
  const channel = Blake2sChannel.create();
  QueryUtils.validateQueryChannel(channel);
  expect(Queries.generate(channel, 0, 10).positions).toEqual([0]);
});
