import { expect, test } from 'bun:test';
import { summarize } from './cairo-compare';

const measurements = (a: number, b: number, c: number) => [a, b, c].map((ms, i) => ({
  fixture: 'test', chromium: '100', lanes: 4, lowMemory: false, bytes: 128, parity: 'rust', sha256: 'test',
  upload: 128 * (i + 1),
  cold: !i, ms, stages: [['witness', ms / 4] as [string, number]], readback: 0, publicBytes: 0,
}));

test('comparison reports separate cold and warm medians across matched browser runs', () => {
  const first = measurements(90, 12, 18), second = measurements(60, 9, 6);
  const { cold, warm } = summarize([first, second]);
  expect(cold.speedup).toBe(1.5);
  expect(warm.speedup).toBe(2);
  expect(warm.after.medianStagesMs.witness).toBe(7.5 / 4);
  expect(warm.after.upload).toBe(320);
  expect(cold.before.upload).toBe(128);
  expect(() => summarize([first, []])).toThrow('unbalanced');
  expect(() => summarize([first, first.slice(0, 1).concat(first.slice(0, 2))])).toThrow('missing');
  for (const patch of [{ sha256: 'other' }, { lanes: 2 }, { adapter: {} }, { chromium: '101' }, { lowMemory: true }])
    expect(() => summarize([first, second.map(s => ({ ...s, ...patch }))])).toThrow('mismatched');
  expect(() => summarize([first, measurements(1, NaN, 3)])).toThrow('invalid prover timing');
  expect(() => summarize([first, second.map(s => ({ ...s, upload: -1 }))])).toThrow('invalid byte count');
});
