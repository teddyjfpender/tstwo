import { expect, test } from 'bun:test';
import { executeCairo } from '../packages/cairo/vm';
import { cairoCase, suite } from './cairo-cases.mjs';

test('scaling axes change only the intended Cairo workload', () => {
  const reference = JSON.stringify(cairoCase('bitwise').program);
  for (const fixture of suite.filter(name => name.startsWith('bitwise-'))) {
    const [, axis, value] = fixture.split('-');
    const size = Number(value);
    const { program, expected } = cairoCase(fixture);
    const vm = executeCairo(Buffer.from(JSON.stringify(program)));
    expect(expected).toBeUndefined();
    expect(vm.relocatable_memory[0]!.length).toBe(axis === 'iterations' ? 52 : size);
    // 23 setup/return rows, 13 rows per iteration and two words per linear instruction.
    const steps = axis === 'iterations' ? 23 + 13 * size : 673 + (axis === 'linear' ? (size - 52) / 2 : 0);
    expect(vm.relocatable_trace.length).toBe(steps);
  }
  expect(JSON.stringify(cairoCase('bitwise').program)).toBe(reference);
  expect(() => cairoCase('bitwise-words-999')).toThrow('unknown Cairo fixture');
});
