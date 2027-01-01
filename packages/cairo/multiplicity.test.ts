import { expect, test } from 'bun:test';
import { P, type SparseColumns } from '@tstwo/core/protocol';
import { MultiplicityColumn } from './multiplicity';

test('multiplicity rows are sorted, unique and never wrap to zero', () => {
  const sparse: SparseColumns = new WeakMap();
  const col = new MultiplicityColumn(1 << 14, true);
  col.add(16383);
  col.add(3, 2);
  col.add(0, P - 1);
  col.add(3);
  expect(() => col.add(0)).toThrow('invalid lookup multiplicity');
  expect(() => col.add(2, 0)).toThrow('invalid lookup multiplicity');
  expect(() => col.add(16384)).toThrow('lookup out of range');
  expect(() => col.add(-1)).toThrow('lookup out of range');
  col.publish(sparse);
  expect(sparse.get(col.values)).toEqual([0, 3, 16383]);
  expect(col.values[0]).toBe(P - 1);
  expect(col.values[3]).toBe(3);
});

test('sparse counters drop the index at either density bound', () => {
  const sparse: SparseColumns = new WeakMap();
  for (const size of [1 << 14, 1 << 20]) {
    const limit = Math.min(4096, size >>> 6);
    for (const count of [0, limit, limit + 1]) {
      const col = new MultiplicityColumn(size, true);
      for (let i = count; i > 0; i--) col.add(i);
      col.publish(sparse);
      if (count > limit) expect(sparse.has(col.values)).toBe(false);
      else expect(sparse.get(col.values)).toHaveLength(count);
    }
  }
  for (const col of [new MultiplicityColumn(1 << 13, true), new MultiplicityColumn(1 << 20, false)]) {
    col.add(0);
    col.publish(sparse);
    expect(sparse.has(col.values)).toBe(false);
  }
});
