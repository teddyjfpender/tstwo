import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { executeCairo } from './vm';
import { adaptCairo } from './adapter';
import { expandWitness } from './witness';
import { checkCairoExecution } from './prove';

const read = (name: string) =>
  JSON.parse(
    brotliDecompressSync(
      readFileSync(new URL('./vectors/' + name + '.json.br', import.meta.url)),
    ).toString(),
  );
const cases: { name: string; program: object; vm: string; claim: string; trace: string }[] =
  read('executions');
const bytes = (x: unknown) => Buffer.from(JSON.stringify(x));
const digest = (x: unknown) => createHash('sha256').update(bytes(x)).digest('hex');
for (const v of cases)
  test(
    'Rust VM, claim and every trace column: ' + v.name,
    () => {
      const vm = executeCairo(bytes(v.program));
      expect(digest(vm)).toBe(v.vm);
      const { claim, components } = expandWitness(adaptCairo(vm));
      expect(digest(claim)).toBe(v.claim);
      const hash = createHash('sha256');
      for (const { cols } of components)
        for (const col of cols) {
          const n = Buffer.alloc(4);
          n.writeUInt32LE(col.length);
          hash.update(n).update(new Uint8Array(col.buffer, col.byteOffset, col.byteLength));
        }
      expect(hash.digest('hex')).toBe(v.trace);
    },
    60000,
  );

test('replay Rust proof with standalone AIR and reject a different program or parameter set', () => {
  const [, proof] = read('opcodes');
  const program = cases.find((x) => x.name === 'all_opcode_components')!.program;
  const params = { powBits: 8, queries: 18, pedersen: false };
  expect(checkCairoExecution(bytes(program), bytes(proof), params)).toEqual(
    proof.claim.public_data,
  );
  expect(() =>
    checkCairoExecution(bytes(program), bytes(proof), { ...params, queries: 19 }),
  ).toThrow('parameters');
  proof.claim.public_data.public_memory.program[11][1][0] ^= 1;
  expect(() => checkCairoExecution(bytes(program), bytes(proof), params)).toThrow('execution');
});
test('unknown hints, runaway execution and invalid program words fail closed', () => {
  const p = cases[0]!.program;
  expect(() =>
    executeCairo(bytes({ ...p, hints: { 0: [{ code: 'raise Exception()' }] } })),
  ).toThrow('unsupported hint');
  expect(() => executeCairo(bytes(p), 1)).toThrow('step limit');
  expect(() => executeCairo(bytes({ ...p, data: ['-1'] }))).toThrow('noncanonical');
});

test('invalid instruction forms fail during decoding before operand access', () => {
  const p = cases[0]!.program;
  // Set all three signed offsets to zero.
  const decode = (flags: number) => () =>
    executeCairo(
      bytes({ ...p, hints: {}, data: [String((BigInt(flags) << 48n) | 0x800080008000n)] }),
    );
  expect(decode(1 << 2)).toThrow('invalid Cairo flags'); // immediate must be pc + 1
  expect(decode((4 << 7) | (1 << 5))).toThrow('invalid Cairo flags'); // conditional jump with addition
  expect(decode(1 << 12)).toThrow('invalid Cairo call');
  expect(decode(2 << 12)).toThrow('invalid Cairo return');
  expect(decode(1 << 15)).toThrow('invalid BLAKE2s flags');
  expect(decode(2 << 15)).toThrow('invalid BLAKE2s flags');
  expect(decode(3 << 15)).toThrow('invalid QM31 flags');
});
