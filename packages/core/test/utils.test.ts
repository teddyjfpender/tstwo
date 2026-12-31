import { test, expect } from 'bun:test';
import { bitReverseIndex } from '../src/utils';

test('bit reversal matches fixed-width binary strings', () => {
  for (const width of [1, 3, 8, 16, 30]) {
    for (const n of [0, 1, 2 ** width - 1, Math.floor(2 ** width / 3)]) {
      const reversed = n.toString(2).padStart(width, '0').split('').reverse().join('');
      expect(bitReverseIndex(n, width)).toBe(parseInt(reversed, 2));
    }
  }
});
