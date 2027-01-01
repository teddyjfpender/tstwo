import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { executeCairo } from './vm';
import { adaptCairo } from './adapter';
import { expandWitness, provingWitness, type Component } from './witness';
import { checkCairoExecution } from './prove';
import { first, pedersenLookup } from './pedersen';
import { cairoProgram, rowPrograms, type Rule } from './schedule';
import components from './components';
import { publicColumns, publicValues, preprocess } from './public';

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
function traceDigest(components: Component[]) {
  const hash = createHash('sha256');
  for (const { cols } of components)
    for (const col of cols) {
      const n = Buffer.alloc(4);
      n.writeUInt32LE(col.length);
      hash.update(n).update(new Uint8Array(col.buffer, col.byteOffset, col.byteLength));
    }
  return hash.digest('hex');
}
for (const v of cases)
  test(
    'Rust VM, claim and every trace column: ' + v.name,
    () => {
      const vm = executeCairo(bytes(v.program));
      expect(digest(vm)).toBe(v.vm);
      const { claim, components } = expandWitness(adaptCairo(vm));
      expect(digest(claim)).toBe(v.claim);
      expect(traceDigest(components)).toBe(v.trace);
    },
    60000,
  );

test('Cairo sparse hints describe exactly the nonzero rows of generated counters', () => {
  const fixture = cases.find(c => c.name === 'all_opcode_components')!;
  const { components, sparse } = provingWitness(adaptCairo(executeCairo(bytes(fixture.program))));
  let tracked = 0;
  for (const { cols, name } of components) {
    for (const col of cols) {
      const indices = sparse.get(col);
      if (name === 'verify_bitwise_xor_12') expect(indices).toBeDefined();
      if (!indices) continue;
      const expected = [];
      for (let j = 0; j < col.length; j++) if (col[j]) expected.push(j);
      expect(indices).toEqual(expected);
      tracked++;
    }
  }
  expect(tracked).toBeGreaterThan(16);
  expect(traceDigest(components)).toBe(fixture.trace);
}, 60000);

test('word tiles agree with the scalar interpreter through the last padded row', () => {
  const fixture = cases.find(c => c.name === 'bitwise')!;
  const program = structuredClone(fixture.program) as { data: string[] };
  expect(program.data.slice(34, 36)).toEqual(['0x400780017fff8000', '0x32']);
  program.data[35] = '0x401'; // Cross a tile and force padding in the builtin.
  const input = adaptCairo(executeCairo(bytes(program)));
  const tiled = expandWitness(input);
  const programs = [...rowPrograms.values()].filter(([name]) =>
    name.includes('_opcode') || name === 'bitwise_builtin');
  try {
    // Negation is a scalar operation. Appending it to the register file
    // without changing an output forces the scalar path on the same inputs.
    for (const [name, ops, outs, targets] of programs)
      rowPrograms.set(name, [name, [...ops, ['neg', outs[0]!]], outs, targets]);
    const scalar = expandWitness(input);
    expect(tiled.claim).toEqual(scalar.claim);
    expect(traceDigest(tiled.components)).toBe(traceDigest(scalar.components));
  } finally {
    for (const program of programs) rowPrograms.set(program[0], program);
  }
}, 60000);

test('Poseidon rows and range multiplicities match with and without repeated-row sharing', () => {
  const fixture = cases.find(c => c.name === 'poseidon')!;
  const input = adaptCairo(executeCairo(bytes(fixture.program)));
  const programs = [
    'cube_252', 'range_check_felt_252_width_27',
    'poseidon_3_partial_rounds_chain', 'poseidon_full_round_chain',
  ].map(name => rowPrograms.get(name)!);
  try {
    for (const [name, ops, outs, targets] of programs) {
      // Move the chain id read out of its designated register. The
      // general interpreter must still produce every subsidiary row.
      if (name.endsWith('_chain')) {
        const changed = [...ops, ops[1]!];
        changed[1] = ['get', 0, 1];
        rowPrograms.set(name, [name, changed, [ops.length, ...outs.slice(1)], targets]);
        continue;
      }
      // Force index-dependent leaves to execute every row, including padding.
      const i = ops.length;
      rowPrograms.set(name, [
        name,
        [...ops, ['i'], ['-', i, i], ['+', outs[0]!, i + 1]],
        [i + 2, ...outs.slice(1)],
        targets,
      ]);
    }
    expect(traceDigest(expandWitness(input).components)).toBe(fixture.trace);
  } finally {
    for (const program of programs) rowPrograms.set(program[0], program);
  }
}, 60000);

test('dense public tables agree with random access across bit boundaries', () => {
  for (const col of publicColumns()) {
    if (col.log > 20) continue;
    const dense = publicValues(col);
    expect(dense.length).toBe(2 ** col.log);
    for (let i = 1; i < dense.length; i *= 2) {
      expect(dense[i - 1]).toBe(col.value(i - 1));
      expect(dense[i]).toBe(col.value(i));
    }
    expect(dense[dense.length - 1]).toBe(col.value(dense.length - 1));
  }
});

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

test('Cairo infers a pointer difference and adds it back on the left', () => {
  // ap += 11. Solve [ap - 11] = [ap] + [ap - 11], then copy via 0 + ptr.
  const data = ['0x40780017fff7fff', '0xb', '0x40307ff580007ff5', '0x40307ff580008001'];
  const run = () => executeCairo(bytes({ ...cases[0]!.program, hints: {}, data }));
  expect(run().relocatable_memory[1]!.slice(13)).toEqual([
    { Int: '0x0' }, { RelocatableValue: { segment_index: 2, offset: 0 } },
  ]);
  data[2] = '0x40307ff680007ff5';
  expect(run).toThrow('invalid pointer arithmetic');
});

test('public table selects the right limb and row for each Pedersen coordinate', () => {
  const points = Array.from({ length: 56 }, (_, j) => Uint32Array.of(j, j + 1));
  const cols = publicColumns(true, points).filter(c => c.name.startsWith('pedersen_points_'));
  expect(cols.map(c => c.value(1))).toEqual(points.map(p => p[1]!));
  expect(first.add(first).toAffine()).toEqual(first.double().toAffine());
  expect(() => pedersenLookup().get(2 ** 23)).toThrow("out of bounds");
});

test('row interpreter preserves double negation and rejects unknown instructions', () => {
  const program = rowPrograms.get('verify_instruction')!;
  const [, ops, outs, targets] = program;
  const input = adaptCairo(executeCairo(bytes(cases.find(c => c.name === 'bitwise')!.program)));
  const changed = [...outs];
  changed[0] = ops.length + 1;
  try {
    rowPrograms.set(program[0], [program[0], [...ops, ['neg', outs[0]!], ['neg', ops.length]], changed, targets]);
    const c = expandWitness(input).components.find(c => c.name === program[0])!;
    expect(c.cols[0]![0]).toBe(input.inst_cache[0]![0]);
    rowPrograms.set(program[0], [program[0], [['unknown']], outs, targets]);
    expect(() => expandWitness(input)).toThrow('unsupported row operation');
  } finally { rowPrograms.set(program[0], program); }
}, 60000);

test('Cairo shares commutative expressions and preserves ordered differences and relation checks', () => {
  const [rules]: [Rule[]] = components;
  const rule = rules.find(([name]) => name === 'verify_instruction')!;
  const constraints = rule[4], relations = rule[5];
  const count = constraints.length, arity = relations.length;
  try {
    constraints.push(['*', 't0', 't1'], ['*', 't1', 't0'], ['-', 't0', 't1'], ['-', 't1', 't0']);
    const program = cairoProgram('verify_instruction', 4);
    const [xy, yx, xMinusY, yMinusX] = program.constraints.slice(count);
    expect(xy).toBe(yx!);
    expect(xMinusY).not.toBe(yMinusX!);
    const regs = program.base(col => col === program.fixed ? 9 : 3);
    expect(regs[xy!]).toBe(27);
    expect(regs[xMinusY!]).toBe(6);
    expect(regs[yMinusX!]).toBe(0x7fffffff - 6);

    const input = adaptCairo(executeCairo(bytes(cases.find(c => c.name === 'bitwise')!.program)));
    constraints.length = count;
    constraints.push(1);
    expect(() => expandWitness(input)).toThrow('invalid verify_instruction constraint');
    constraints.length = count;
    relations.push(['UnknownRelation', 1, ['t0']]);
    expect(() => expandWitness(input)).toThrow('unsupported subsidiary relation');
  } finally {
    constraints.length = count;
    relations.length = arity;
  }
});

test('the single-worker table propagates a storage failure before filling points', () => {
  expect(() => preprocess({ pedersen: true, store(name, data) {
    expect([name, data.length]).toEqual(['b0', 4 * 2 ** 23]);
    throw Error('storage unavailable');
  } })).toThrow('storage unavailable');
});
