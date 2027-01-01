import { expect, test } from 'bun:test';
import { P, mulM31 } from '@tstwo/core/protocol';
import { cairoProgram, type RowProgram } from './schedule';
import { airColumns, wordColumns } from './witness-columns';

function run(ops: RowProgram[1], outs: number[] = [ops.length - 1]) {
  const source = { ids: [0], limb: () => 0 };
  return wordColumns(['test_opcode', ops, outs, {}], [], 900, 1024, 0, source);
}

test('column schedule handles zero inverses, static projections and a partial final tile', () => {
  const cols = run([
    ['i'], ['inverse', 0], ['en'], ['tuple', 0, 2], ['get', 3, 1],
    ['c', 0x10003], ['low', 5],
  ], [1, 4, 6])!;
  expect(cols[0]![0]).toBe(0);
  for (let i = 1; i < 1024; i++) expect(mulM31(i, cols[0]![i]!)).toBe(1);
  expect(cols[1]!.slice(898, 902)).toEqual(Uint32Array.of(1, 1, 0, 0));
  expect(cols[2]![1023]).toBe(3);
});

test('unsupported schedules fall back before reading memory or writing rows', () => {
  expect(run([['c', 3], ['memory_address_to_id', 0], ['widening_mul', 0, 1]])).toBeUndefined();
  expect(run([['c', 5], ['get', 0, 0]])).toBeUndefined();
  expect(run([['c', 5], ['get_m31', 0, 0]])).toBeUndefined();
  expect(run([['input'], ['+', 0, 0]])).toBeUndefined();
  expect(run([['input']])).toBeUndefined();
  expect(() => run([['c', 3], ['memory_address_to_id', 0]])).toThrow('operand outside memory');
  expect(() => run([['c', P]])).toThrow('invalid witness');
});

test('AIR registers agree with scalar evaluation across tile boundaries', () => {
  for (const name of ['add_opcode', 'bitwise_builtin']) {
    const p = cairoProgram(name, 10, 11);
    const cols = Array.from({ length: p.offsets.length - p.fixed }, (_, k) =>
      Uint32Array.from({ length: 1024 }, (_, i) => ((i + 3) * (k + 13)) % P));
    const fixed = p.fixedIds.map(() => ({ value: (i: number) => i }));
    const block = airColumns(p, cols, fixed)!;
    for (let offset = 0; offset < 1024; offset += block.width) {
      const regs = block.read(offset);
      for (const i of [0, 1, block.width - 1]) {
        const scalar = p.base(k => k < p.fixed ? offset + i : cols[k - p.fixed]![offset + i]!);
        const captured = Uint32Array.from(scalar, (_, j) => regs[j * block.width + i]!);
        expect(captured).toEqual(scalar);
      }
    }
  }
});
