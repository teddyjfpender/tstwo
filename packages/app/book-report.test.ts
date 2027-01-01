import { expect, test } from 'bun:test';
import book from './book-data.json';
import { reportExport, reportInputs, reportSource, reportSystems, reportValue, systemName } from './book-report';

test('published inputs and system labels distinguish the special implementations', () => {
  expect(reportInputs('fib')).toEqual(book.cases.fib.inputs);
  expect(reportSystems('fib').slice(0, 3).map(systemName)).toEqual(['Stwo', 'SP1', 'RISC Zero']);
  expect(reportSystems('blake').map(systemName)).toEqual(['Stwo BLAKE', 'SP1', 'RISC Zero']);
  for (const [axis, { series }] of Object.entries(book.cases)) {
    const systems = reportSystems(axis);
    expect(systems.sort()).toEqual(Object.keys(series).sort());
    expect(new Set(systems.map(systemName)).size).toBe(systems.length);
  }
});

test('chart units and failures preserve the published values, exports retain the raw tables', () => {
  expect(reportValue('fib', 'openvm', 'proveMs', 7)).toBe(1042580);
  expect(reportValue('fib', 'stone', 'bytes', 1)).toBe(129800);
  expect(reportValue('fib', 'stwo', 'verifyMs', 0)).toBe(41);
  expect(reportValue('fib', 'stwo', 'steps', 0)).toBe(262143);
  expect(reportValue('fib', 'stwo', 'peakGiB', 0)).toBe(11.08);
  expect(reportValue('fib', 'openvm', 'steps', 0)).toBeNull();
  expect(reportValue('fib', 'stone', 'proveMs', 2)).toBe('oom');
  expect(reportValue('fib', 'jolt', 'bytes', 7)).toBe('error');
  expect(reportSource).toEqual(book.source);
  expect(reportExport('fib')).toEqual({ source: book.source, cases: { fib: book.cases.fib } });
});

test('invalid indices and inherited properties never resolve to measurements', () => {
  for (const i of [-1, 0.5, NaN, Infinity, reportInputs('fib').length])
    expect(reportValue('fib', 'stwo', 'proveMs', i)).toBeNull();
  expect(reportInputs('constructor')).toEqual([]);
  expect(reportSystems('__proto__')).toEqual([]);
  expect(reportValue('fib', 'toString', 'bytes', 0)).toBeNull();
  expect(reportValue('fib', 'stwo', 'constructor', 0)).toBeNull();
  expect(reportExport('__proto__').cases).toEqual({});
});
