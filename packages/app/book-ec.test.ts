import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1';
import { executeCairo, type VmOutput } from '@tstwo/cairo';
import { doublingParts, doublingProgram } from './book-ec';
import { bookSweeps } from './book-sweeps';
import { partCount } from './part-count';
import { execute } from './vendor/cairo-vm-c/vm.mjs';

const wasm = await WebAssembly.compile(await Bun.file(new URL('./vendor/cairo-vm-c/book.wasm', import.meta.url)).arrayBuffer());

function run(program: ReturnType<typeof doublingProgram>) {
  const result: VmOutput = execute(wasm, program);
  expect(isDeepStrictEqual(result, executeCairo(Buffer.from(JSON.stringify(program))))).toBe(true);
  expect(result.public_memory_offsets[2]).toEqual([0, 1, 2, 3, 4, 5]);
  return result.relocatable_memory[2]!.map(cell => {
    if (!cell || !('Int' in cell)) throw Error('Expected a public coordinate');
    return BigInt(cell.Int);
  });
}

function coordinates(limbs: bigint[]) {
  expect(limbs).toHaveLength(6);
  const read = (start: number) => limbs.slice(start, start + 3).reduceRight((a, b) => (a << 86n) + b, 0n);
  return { x: read(0), y: read(3) };
}

test('single-program doubling agrees with independent public point arithmetic', () => {
  let expected = secp256k1.ProjectivePoint.BASE;
  let i = 0;
  for (const n of [1, 16, 32, 64, 128, 256]) {
    while (i < n) {
      expected = expected.double();
      i++;
    }
    expect(coordinates(run(doublingProgram(n)))).toEqual(expected.toAffine());
  }
});

test('each part continues from the previous verified Cairo output', () => {
  const parts = doublingParts(512);
  let expected = secp256k1.ProjectivePoint.BASE;
  let part = parts.next(), count = 0;
  while (!part.done) {
    const limbs = run(part.value);
    for (let i = 0; i < 256; i++) expected = expected.double();
    expect(coordinates(limbs)).toEqual(expected.toAffine());
    part = parts.next(limbs);
    count++;
  }
  expect(count).toBe(2);
});

test('every size starts with the original 256-doubling program and checks the public endpoint', () => {
  for (const n of bookSweeps.ec!.sizes) {
    expect(partCount('ec', n)).toBe(n / 256);
    const parts = doublingParts(n);
    const first = parts.next().value;
    expect(createHash('sha256').update(JSON.stringify(first)).digest('hex'))
      .toBe('1ba9213dea5eca998d34150d5bb702fb890146bb764634ed71565fe55634576c');
    expect(() => parts.next(Array<bigint>(6).fill(0n))).toThrow('public doubling coordinates');
  }
  const parts = doublingParts(512);
  parts.next();
  expect(() => parts.next([])).toThrow('public doubling coordinates');
});

test('reject malformed doubling counts and prevent overfilling the small WASM VM', async () => {
  for (const n of [0, 255, 256.5, 768, 65536, NaN])
    expect(() => doublingParts(n).next()).toThrow('Unsupported doubling count');
  expect(() => doublingProgram(0)).toThrow('Unsupported doubling count');
  expect(() => doublingProgram(1.5)).toThrow('Unsupported doubling count');
  const small = await WebAssembly.compile(await Bun.file(new URL('./vendor/cairo-vm-c/cairo.wasm', import.meta.url)).arrayBuffer());
  const program = doublingProgram(1);
  program.data.length = 65537;
  expect(() => execute(small, program)).toThrow('Cairo program exceeds VM capacity');
});
