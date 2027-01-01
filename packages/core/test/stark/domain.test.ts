import { expect, test } from 'bun:test';
import { at, Domain, doubleBaseX, inv } from '../../src/stark/math';

test('compact twiddles and dense coordinates match independent circle point lookups', () => {
  for (const log of [0, 1, 2, 3, 4, 8, 13, 17]) {
    const d = new Domain(log);
    expect(d.size).toBe(2 ** log);
    expect(d.forward).toHaveLength(log);
    // Check the few boundary points of each low-bit symmetry, including
    // the transition between two consecutive halves of the largest coset.
    const positions = [0, 1, 2, 3, 4, 6, 7, 8, 15, 16, d.size / 2 - 1, d.size / 2, d.size - 1];
    for (const i of positions.filter(i => Number.isInteger(i) && i >= 0 && i < d.size)) {
      expect([d.x[i], d.y[i]]).toEqual(at(log, i));
    }
    for (let s = 0; s < log; s++) {
      const tw = d.forward[s]!, stride = 2 ** (s + 1);
      expect(tw.length).toBe(d.size / stride);
      for (const j of [0, tw.length >>> 1, tw.length - 1]) {
        const [x, y] = at(log, j * stride);
        let expected = s ? x : y;
        for (let k = 1; k < s; k++) expected = doubleBaseX(expected);
        expect(tw[j]).toBe(expected);
        expect(d.backward[s]![j]).toBe(inv(expected));
      }
    }
  }
});
