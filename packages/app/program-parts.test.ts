import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { executeCairo, type VmOutput } from '@tstwo/cairo';
import { prime } from './book-asm';
import { bookProgram, programParts } from './book-programs';
import { partCount, programPartSize } from './part-count';
import { publicOutput } from './proof-parts';
import { execute } from './vendor/cairo-vm-c/vm.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL('./vendor/cairo-vm-c/book.wasm', import.meta.url)));

// Exercise the real VM and pass only segment 2 from one execution to the next.
// Replay the last part independently, including any short final block.
function outputs(axis: string, n: number) {
  const parts = programParts(axis, n), count = partCount(axis, n);
  const results: bigint[][] = [];
  const slices = new Set<string>();
  let part = parts.next();
  while (!part.done) {
    const program = part.value;
    if (axis === 'mat-mul') slices.add(program.data.join(','));
    const result: VmOutput = execute(wasm, program);
    if (results.length === count - 1)
      expect(result).toEqual(executeCairo(Buffer.from(JSON.stringify(program))));
    const output = publicOutput(result);
    results.push(output);
    part = parts.next(output);
  }
  expect(results).toHaveLength(count);
  if (axis === 'mat-mul') expect(slices.size).toBe(count);
  return results;
}

test('single-part programs still use the original instruction stream', () => {
  for (const [axis, size] of Object.entries({ ...programPartSize, 'mat-mul': 32 })) {
    const parts = programParts(axis, size);
    expect(parts.next().value).toEqual(bookProgram(axis, size));
    expect(parts.next([]).done).toBe(true);
  }
});

// Fast doubling provides an independent check of every iterative VM boundary.
function fibPair(n: number): [bigint, bigint] {
  let a = 0n, b = 1n;
  for (const bit of n.toString(2)) {
    const even = a * (2n * b + prime - a) % prime;
    const odd = (a * a + b * b) % prime;
    [a, b] = bit === '1' ? [odd, (even + odd) % prime] : [even, odd];
  }
  return [a, b];
}

for (const n of [programPartSize.fib + 1, 4194304]) {
  test('Fibonacci carries the exact consecutive pair through n = ' + n, () => {
    const parts = outputs('fib', n);
    parts.slice(0, -1).forEach((pair, i) => expect(pair).toEqual(fibPair((i + 1) * programPartSize.fib)));
    expect(parts.at(-1)).toEqual([fibPair(n)[0]]);
  }, 30000);
}

for (const n of [64, 128]) {
  test('distinct row slices concatenate to the full ' + n + ' × ' + n + ' matrix', () => {
    const rows = outputs('mat-mul', n);
    for (const slice of rows) expect(slice).toHaveLength(n * n / rows.length);
    expect(rows.flat()).toEqual(Array<bigint>(n * n).fill(BigInt(2 * n)));
  }, 30000);
}

const hash = (bytes: Buffer) => createHash('blake2s256').update(bytes).digest();
const words = (bytes: Buffer) => Array.from({ length: 8 }, (_, i) => BigInt(bytes.readUInt32LE(i * 4)));

for (const n of [programPartSize.blake + 1, 65536, 262144]) {
  test('BLAKE2s retains cumulative counters and finalizes only once at byte ' + n, () => {
    expect(outputs('blake', n).at(-1)).toEqual(words(hash(Buffer.alloc(n, 0x50))));
  });
}

for (const n of [programPartSize['blake-chain'] + 1, 16384]) {
  test('BLAKE2s chain resumes at each digest through hash ' + n, () => {
    let bytes: Buffer = Buffer.alloc(32, 0x50), done = 0;
    for (const output of outputs('blake-chain', n)) {
      const end = Math.min(n, done + programPartSize['blake-chain']);
      for (; done < end; done++) bytes = hash(bytes);
      expect(output).toEqual(words(bytes));
    }
  });
}

test('reject oversized requests and malformed public state before compiling another part', () => {
  expect(() => programParts('blake', 262145).next()).toThrow('range');
  expect(() => programParts('fib', -1).next()).toThrow('size');
  for (const [axis, state] of [
    ['fib', [1n]], ['fib', [0n, prime]],
    ['blake', Array<bigint>(8).fill(-1n)], ['blake-chain', Array<bigint>(8).fill(1n << 32n)],
  ] as const) {
    const parts = programParts(axis, programPartSize[axis] + 1);
    parts.next();
    expect(() => parts.next([...state])).toThrow('Invalid continuation');
  }
});
