import { expect, test } from 'bun:test';
import { at, Domain, doubleBaseX, inv } from '../../src/stark/math';
import { provingDomain, reusableDomain } from '../../src/stark/domains';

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

test('provers share canonical x stages without sharing user-created domains', () => {
  // Check every element, including the signed permutation in the y stage.
  const top = provingDomain(16);
  for (const log of [2, 3, 4, 9, 12, 15, 16]) {
    const direct = new Domain(log);
    const view = provingDomain(log, 16);
    expect(reusableDomain(direct)).toBe(false);
    expect(reusableDomain(view)).toBe(true);
    expect(provingDomain(log)).toBe(view);
    expect(view.forward).toEqual(direct.forward);
    expect(view.backward).toEqual(direct.backward);
    if (log >= 3) {
      expect(view.forward[1]).toBe(top.forward[17 - log]!);
      expect(view.backward[1]).toBe(top.backward[17 - log]!);
    }
    direct.forward[0]![0] = 0;
    expect(view.forward[0]![0]).not.toBe(0);
  }
});

test('quotient tiles overwrite both coordinate buffers and enforce alignment and bounds', () => {
  const domain = provingDomain(17);
  const xs = new Uint32Array(32768), ys = new Uint32Array(xs.length);
  for (const start of [65536, 98304, 0, 32768]) {
    domain.coordinates(start, xs, ys);
    for (const i of [0, 1, 2, 3, 555, 16384, 32767])
      expect([xs[i], ys[i]]).toEqual(at(domain.log, start + i));
  }
  for (const start of [-4, 1, 3.2, 98308]) expect(() => domain.coordinates(start, xs, ys)).toThrow();
  expect(() => domain.coordinates(0, xs, ys.subarray(1))).toThrow();
  expect(() => domain.coordinates(0, xs.subarray(2), ys.subarray(2))).toThrow();
});
