import { expect, test } from 'vitest';
import { BaseColumn } from '../../src/backend/simd/column';
import { M31 } from '../../src/fields/m31';

test('packed fixture columns agree with a flat model across lane boundaries', () => {
  for (const length of [0, 1, 15, 16, 17, 65]) {
    const model = Array.from({length}, (_, i) => M31.from(i));
    const packed = BaseColumn.fromCpu(model);
    expect(packed.data.length).toBe(Math.ceil(length / 16));
    for (let i = length - 1; i >= 0; i--) {
      expect(packed.at(i)).toEqual(model[i]!);
      packed.set(i, model[i] = M31.from(length - i));
    }
    expect(packed.toCpu()).toEqual(model);
    expect(() => packed.at(length)).toThrow(RangeError);
    expect(() => packed.set(-1, M31.zero())).toThrow(RangeError);
  }
});
