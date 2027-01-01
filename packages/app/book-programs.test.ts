import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { adaptCairo, executeCairo, expandWitness, type VmOutput } from '@tstwo/cairo';
import { Cairo, prime } from './book-asm';
import { bookProgram } from './book-programs';
import { bookSweeps } from './book-sweeps';
import { partCount } from './part-count';
import { execute } from './vendor/cairo-vm-c/vm.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL('./vendor/cairo-vm-c/book.wasm', import.meta.url)));

function run(program: ReturnType<typeof bookProgram>, expected: bigint[]) {
  expect(program.hints).toEqual({});
  const result: VmOutput = execute(wasm, program);
  expect(result).toEqual(executeCairo(Buffer.from(JSON.stringify(program))));
  expect(result.relocatable_memory[2]).toEqual(expected.map(x => ({ Int: '0x' + x.toString(16) })));
  expect(result.public_memory_offsets[2]).toEqual(expected.map((_, i) => i));
  const input = adaptCairo(result);
  if (result.relocatable_trace.length < 256) {
    const { output } = expandWitness(input).claim.public_data.public_memory;
    expect(output.map(([, limbs]) => limbs.reduceRight((x, w) => (x << 32n) + BigInt(w), 0n))).toEqual(expected);
  }
  return input.state_transitions.casm_states_by_opcode;
}

function sizes(id: string, extra: number[]) {
  return new Set([...extra, ...bookSweeps[id]!.sizes.filter(n => partCount(id, n) === 1)]);
}

for (const n of sizes('fib', [0, 1, 2, 32, 33, 34, 65, 512])) {
  test('Fibonacci in the Cairo field at n = ' + n, () => {
    let a = 0n, b = 1n;
    for (let i = 0; i < n; i++) [a, b] = [b, (a + b) % prime];
    run(bookProgram('fib', n), [a]);
  });
}

for (const n of sizes('mat-mul', [1, 3])) {
  test('all entries of the ' + n + ' × ' + n + ' matrix product are public', () => {
    const ops = run(bookProgram('mat-mul', n), Array<bigint>(n * n).fill(BigInt(2 * n)));
    expect(ops.mul_opcode_small).toHaveLength(n ** 3);
  });
}

for (const id of ['blake', 'blake-chain']) {
  const chain = id === 'blake-chain';
  for (const n of sizes(id, chain ? [0, 1, 2] : [0, 1, 3, 4, 63, 64, 65, 128, 129])) {
    test(id + ' at n = ' + n + ' matches independent BLAKE2s-256', () => {
      let bytes: Buffer = Buffer.alloc(chain ? 32 : n, 0x50);
      for (let i = 0; i < (chain ? n : 1); i++)
        bytes = createHash('blake2s256').update(bytes).digest();
      const expected = Array.from({ length: 8 }, (_, i) => BigInt(bytes.readUInt32LE(4 * i)));
      const ops = run(bookProgram(id, n), expected);
      expect(ops.blake_compress_opcode).toHaveLength(chain ? n : Math.max(1, Math.ceil(n / 64)));
    });
  }
}

test('assembler resolves direct and indirect operands and returns builtin stop pointers', () => {
  const c = new Cairo();
  const x = c.constant(13), y = c.constant(5), z = c.sub(x, y);
  c.write(c.bitwise, 0, x);
  c.write(c.bitwise, 1, y);
  c.write(c.rangeCheck, 0, z);
  c.write(c.rangeCheck96, 0, c.mulImm(z, 2));
  // Reading OR also establishes the final cell of the bitwise segment.
  const cells = [z, c.read(c.bitwise, 4), c.read(c.rangeCheck96, 0), c.addImm(y, -6n)];
  run(c.finish(cells, { bitwise: 5, rangeCheck: 1, rangeCheck96: 1 }), [8n, 13n, 16n, prime - 1n]);
});

test('unsupported sizes and unencodable offsets fail before execution', () => {
  for (const n of [-1, 2.5, NaN, Infinity]) expect(() => bookProgram('fib', n)).toThrow('Invalid');
  expect(() => bookProgram('unknown', 1)).toThrow('Unsupported');
  expect(() => bookProgram('mat-mul', 0)).toThrow('Unsupported');
  expect(() => bookProgram('mat-mul', 49)).toThrow('Unsupported');
  expect(() => bookProgram('blake-chain', 16385)).toThrow('Unsupported');
  const c = new Cairo();
  for (const off of [-32769, 32768]) expect(() => c.read(c.output, off)).toThrow('offset out of range');
});
