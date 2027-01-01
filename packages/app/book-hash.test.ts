import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { executeCairo, type VmOutput } from '@tstwo/cairo';
import { bookHash, type HashAxis } from './book-hash';
import { execute } from './vendor/cairo-vm-c/vm.mjs';

const module = await WebAssembly.compile(await Bun.file(new URL('./vendor/cairo-vm-c/book.wasm', import.meta.url)).arrayBuffer());
const sha256 = (input: Uint8Array) => createHash('sha256').update(input).digest();

// Independent Keccak-256 vectors for little-endian uint64(1) words, checked
// with @noble/hashes keccak_256. The SHA3-256 padding would give different bytes.
const keccak = new Map([
  [0, 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'],
  [32, '032d629bd258caa6141ce32b593131b256cf76e93bb49a4b5b260929e8a6c840'],
  [64, '176588e7d83151ff263427c31da49301cad1dbfd09a7bdb1a9da7fa4cacab09a'],
  [128, '7da1159b0cfc15c9ff003fd247f275bde92264bb1df710a655dee27feecba603'],
  [136, '0a97469896e9e4bdb0fc24febc5a7a713a572577ff5e411ee56a32170a5f8c8b'],
  [256, '1a62822a52f177fe292313139de6978d37ab6fb684d570f861d3886dbc389258'],
  [512, '9dfa58709b3e23b7e4e6bc5df9b14c3bf93d041b3065a907b619292136795ac0'],
]);

function run(axis: HashAxis, size: number) {
  const program = bookHash(axis, size);
  const result: VmOutput = execute(module, program);
  const reference = executeCairo(new TextEncoder().encode(JSON.stringify(program)));
  // Compare the complete trace, builtin memory and public offsets. Keep failure
  // reports bounded even for the largest repetition fixture.
  expect(isDeepStrictEqual(result, reference)).toBe(true);
  const sha = axis.startsWith('sha2');
  const digest = result.relocatable_memory[2]!.map(cell => {
    if (!cell || !('Int' in cell)) throw Error('Expected a public digest word');
    const word = Buffer.from(cell.Int.slice(2).padStart(sha ? 8 : 16, '0'), 'hex');
    return (sha ? word : word.reverse()).toString('hex');
  }).join('');
  return { digest, bitwise: result.relocatable_memory[5]!.length, steps: result.relocatable_trace.length };
}

test('Cairo SHA-256 hashes 0x50 messages, including both padding boundaries', () => {
  for (const bytes of [0, 32, 52, 56, 60, 64, 128, 256, 512]) {
    expect(run('sha2', bytes).digest).toBe(sha256(Buffer.alloc(bytes, 0x50)).toString('hex'));
  }
});

test('Cairo SHA-256 chain feeds each digest into the next hash', () => {
  let input: Uint8Array = Buffer.alloc(32, 0x50);
  for (let i = 1; i <= 8; i++) {
    input = sha256(input);
    if ([1, 2, 4, 8].includes(i)) expect(run('sha2-chain', i).digest).toBe(Buffer.from(input).toString('hex'));
  }
});

test('Cairo Keccak-256 handles partial, complete and multiple 136-byte rate blocks', () => {
  for (const [bytes, digest] of keccak) expect(run('sha3', bytes).digest).toBe(digest);
});

test('the book Keccak repetition runs each full permutation on the original seed', () => {
  const first = run('sha3-chain', 1);
  expect(first.digest).toBe(keccak.get(32)!);
  expect(first.bitwise).toBeGreaterThan(0);
  for (const count of [2, 4, 8]) {
    const repeated = run('sha3-chain', count);
    expect(repeated.digest).toBe(first.digest);
    expect(repeated.bitwise).toBe(first.bitwise * count);
    expect(repeated.steps).toBeGreaterThan(first.steps * (count - 1));
  }
});

test('reject sizes outside the Cairo word and builtin limits', () => {
  expect(() => bookHash('sha2', 3)).toThrow('Invalid hash input size');
  expect(() => bookHash('sha3', 4)).toThrow('Invalid hash input size');
  expect(() => bookHash('sha2-chain', 0)).toThrow('Invalid hash input size');
  expect(() => bookHash('sha3-chain', 64)).toThrow('bitwise capacity');
});
