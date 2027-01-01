import { expect, test } from 'bun:test';
import { cases, source } from './book-data.json';

const standard = ['jolt', 'sp1', 'openvm', 'r0', 'stone', 'stwo'];
const sha2 = [...standard, 'sp1-precompile', 'r0-precompile', 'openvm-precompile'];
const sha3 = [...sha2, 'stone-precompile'];
const blake = ['sp1', 'r0', 'stwo-precompile'];
const coverage = {
  fib: [32768, 8, standard],
  sha2: [256, 12, sha2],
  'sha2-chain': [8, 13, sha2],
  sha3: [256, 12, sha3],
  'sha3-chain': [8, 13, sha3],
  blake: [2048, 8, blake],
  'blake-chain': [128, 8, blake],
  'mat-mul': [4, 6, standard],
  ec: [256, 8, standard],
} as const;

test('the pinned CPU report covers all published input sizes and systems', () => {
  expect(source.commit).toBe('c2db2af18d87abb3f944a53d8c06e7b0f169c67f');
  expect(source.url).toContain(source.commit);
  expect(Object.keys(cases)).toEqual(Object.keys(coverage));
  for (const id of Object.keys(coverage) as (keyof typeof coverage)[]) {
    const [first, count, systems] = coverage[id];
    expect(cases[id].inputs).toEqual(Array.from({ length: count }, (_, i) => first * 2 ** i));
    expect(Object.keys(cases[id].series)).toEqual(systems);
  }
});

test('all metrics preserve memory limits, errors and unreported cycle counts', () => {
  const totals = { measured: 0, error: 0, oom: 0, missing: 0 };
  const keys = ['proveS', 'verifyMs', 'proofKB', 'cycles', 'memoryGB'] as const;
  for (const { inputs, series } of Object.values(cases)) {
    for (const [system, metrics] of Object.entries(series)) {
      expect(Object.keys(metrics)).toEqual([...keys]);
      for (const metric of keys) {
        const values: (number | string | null)[] = metrics[metric];
        expect(values).toHaveLength(inputs.length);
        for (const [i, cell] of values.entries()) {
          if (metric === 'cycles' && system.startsWith('openvm')) {
            expect(cell).toBeNull();
            totals.missing++;
          } else if (cell === 'error' || cell === 'oom') {
            expect(metrics.proveS[i]).toBe(cell);
            totals[cell]++;
          } else {
            expect(cell).toBeGreaterThan(0);
            expect(typeof metrics.proveS[i]).toBe('number');
            totals.measured++;
          }
        }
      }
    }
  }
  expect(totals).toEqual({ measured: 2673, error: 210, oom: 270, missing: 122 });
});

test('proof sizes stay in decimal KB and columns after omitted cycle counts stay aligned', () => {
  const { stwo, r0 } = cases.fib.series;
  expect(stwo.proveS[0]).toBe(13.198);
  expect(stwo.verifyMs[0]).toBe(41);
  expect(stwo.proofKB[0]).toBe(789.578);
  expect(stwo.memoryGB[0]).toBe(11.08);
  expect(stwo.cycles[0]).toBe(262143);
  expect(r0.cycles[0]).toBe(166215);
  expect(cases.blake.series['stwo-precompile'].proveS.at(-1)).toBe(33.434);
  expect(cases.ec.series.stwo.proveS.at(-1)).toBe(28.304);
});
