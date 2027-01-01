import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { VmOutput } from '@tstwo/cairo';
import { execute } from '../packages/app/vendor/cairo-vm-c/vm.mjs';
import { executeCairo } from '../packages/cairo/vm';
import { siteCases } from './build-site';

const cases = siteCases();
const wasm = new WebAssembly.Module(readFileSync(new URL(
  '../packages/app/vendor/cairo-vm-c/cairo.wasm', import.meta.url,
)));

test('the benchmark suite has seven distinct Rust proof references', () => {
  expect(new Set(cases.map(c => c.id)).size).toBe(7);
  expect(cases).toHaveLength(7);
  for (const { expected } of cases) {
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
