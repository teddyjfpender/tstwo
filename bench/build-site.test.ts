import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { VmOutput } from '@tstwo/cairo';
import { selectFixture, sweeps } from '../packages/app/sweep';
import { execute } from '../packages/app/vendor/cairo-vm-c/vm.mjs';
import { executeCairo } from '../packages/cairo/vm';
import { siteCases } from './build-site';
import { cairoCase, suite } from './cairo-cases.mjs';

const cases = siteCases();
const wasm = new WebAssembly.Module(readFileSync(new URL(
  '../packages/app/vendor/cairo-vm-c/cairo.wasm', import.meta.url,
)));

test('the benchmark suite has seven distinct Rust proof references', () => {
  expect(new Set(cases.map(c => c.id)).size).toBe(7);
  expect(cases).toHaveLength(7);
  for (const fixture of cases) {
    expect(selectFixture(cases, fixture.id)).toBe(fixture);
    const { expected } = fixture;
    expect(expected.bytes).toBeGreaterThan(0);
    expect(expected.sha256).toMatch(/^[a-f0-9]{64}$/);
  }
});

for (const { id, program } of cases) {
  test('C/WASM and TypeScript produce the same complete VM output for ' + id, () => {
    const reference = executeCairo(Buffer.from(JSON.stringify(program)));
    const result: VmOutput = execute(wasm, program);
    expect(result).toEqual(reference);
  });
}

test('scaling an input leaves the pinned bitwise program and Rust reference intact', () => {
  const original = structuredClone(selectFixture(cases, 'bitwise'));
  for (const axis of ['linear', 'words', 'iterations'])
    selectFixture(cases, `bitwise-${axis}-64`);
  expect(selectFixture(cases, 'bitwise')).toEqual(original);
});

for (const [axis, { sizes }] of Object.entries(sweeps)) {
  for (const size of sizes) {
    const id = `bitwise-${axis}-${size}`;
    test('browser input matches TypeScript execution for ' + id, () => {
      const { program, expected } = selectFixture(cases, id);
      expect(expected).toBeUndefined();
      if (suite.includes(id)) expect(program).toEqual(cairoCase(id).program);
      const result: VmOutput = execute(wasm, program);
      expect(result).toEqual(executeCairo(Buffer.from(JSON.stringify(program))));
      expect(program.data.length).toBe(axis === 'iterations' ? 52 : size);
      // The pinned loop runs 50 times at 13 steps each plus 23 fixed steps.
      const steps = axis === 'iterations' ? 23 + 13 * size : 673 + (axis === 'linear' ? (size - 52) / 2 : 0);
      expect(result.relocatable_trace.length).toBe(steps);
    });
  }
}
