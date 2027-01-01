import { expect, test } from 'bun:test';
import { isDeepStrictEqual } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1';
import { executeCairo, type VmOutput } from '@tstwo/cairo';
import { doublingProgram } from './book-ec';
import { bookSweeps } from './book-sweeps';
import { execute } from './vendor/cairo-vm-c/vm.mjs';

const wasm = await WebAssembly.compile(await Bun.file(new URL('./vendor/cairo-vm-c/book.wasm', import.meta.url)).arrayBuffer());

test('Cairo computes the public secp256k1 doubling benchmark at every available size', () => {
  let expected = secp256k1.ProjectivePoint.BASE;
  let i = 0;
  for (const n of [1, ...bookSweeps.ec!.sizes]) {
    while (i < n) {
      expected = expected.double();
      i++;
    }
    const program = doublingProgram(n);
    const result: VmOutput = execute(wasm, program);
    expect(isDeepStrictEqual(result, executeCairo(Buffer.from(JSON.stringify(program))))).toBe(true);
    const limbs = result.relocatable_memory[2]!.map(cell => {
      if (!cell || !('Int' in cell)) throw Error('Expected a public coordinate');
      return BigInt(cell.Int);
    });
    expect(limbs).toHaveLength(6);
    const read = (start: number) => limbs.slice(start, start + 3).reduceRight((a, b) => (a << 86n) + b, 0n);
    expect({ x: read(0), y: read(3) }).toEqual(expected.toAffine());
  }
});

test('reject malformed doubling counts and prevent overfilling the small WASM VM', async () => {
  expect(() => doublingProgram(0)).toThrow('Unsupported doubling count');
  expect(() => doublingProgram(1.5)).toThrow('Unsupported doubling count');
  const small = await WebAssembly.compile(await Bun.file(new URL('./vendor/cairo-vm-c/cairo.wasm', import.meta.url)).arrayBuffer());
  const program = doublingProgram(1);
  program.data.length = 65537;
  expect(() => execute(small, program)).toThrow('Cairo program exceeds VM capacity');
});
