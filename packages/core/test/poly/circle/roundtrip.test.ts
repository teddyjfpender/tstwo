import { expect, test } from 'bun:test';
import { M31, QM31, CirclePoly, SecureCirclePoly, CanonicCoset, CircleEvaluation } from '../../../index';
import { bitReverseIndex } from '../../../src/utils';

test('canonical FFT agrees with point evaluation in bit-reversed order and interpolates', () => {
  for (const log of [2, 3, 5, 7]) {
    const domain = CanonicCoset.new(log).circleDomain();
    const polynomial = (a: number) => CirclePoly.new(
      Array.from({length: domain.size()}, (_, i) => M31.from(a + i * i)));
    const p = polynomial(7), values = p.evaluate(domain);
    expect(values.bitReverseBack().bitReverse().values).toEqual(values.values);
    expect(values.toCpu().interpolate().coeffs).toEqual(p.coeffs);
    for (const i of [0, 1, domain.size() - 1]) {
      const point = domain.at(bitReverseIndex(i, log));
      expect(p.evalAtPoint(point)).toEqual(QM31.from(values.values[i]!));
      expect(p.extend(log + 1).evalAtPoint(point)).toEqual(p.evalAtPoint(point));
    }
    const secure = new SecureCirclePoly([p, polynomial(1), polynomial(2), polynomial(3)]);
    const evals = secure.evaluateWithTwiddles(domain);
    expect(evals.toCpu().interpolateWithTwiddles().polys).toEqual(secure.polys);
    expect(evals.intoCoordinateEvals()[0]!.values).toEqual(values.values);
    expect(secure.evalAtPoint(domain.at(0))).toEqual(evals.values.at(0));
    expect(p.extend(log + 1).isInFftSpace(log)).toBeTrue();
    expect(p.isInFriSpace(log - 1)).toBeFalse();
    expect(() => p.extend(log - 1)).toThrow();
    expect(() => new CircleEvaluation(domain, [])).toThrow('size mismatch');
  }
  for (const n of [0, 3]) expect(() => CirclePoly.new(Array(n).fill(M31.one()))).toThrow();
});

import { TwiddleTree } from '../../../index';
import type { CpuBackend } from '../../../src/backend/cpu';

test('custom backends retain static hooks across order changes and receive explicit twiddles', () => {
  const domain = CanonicCoset.new(2).circleDomain();
  const computed = new TwiddleTree(domain.halfCoset, [1], [2]);
  const provided = new TwiddleTree(domain.halfCoset, [3], [4]);
  const events: unknown[] = [];
  class CustomPoly extends CirclePoly<CpuBackend> {
    static precomputeTwiddles() { return computed; }
    static evaluate(p: CustomPoly, d: typeof domain, tw: unknown) {
      events.push(tw);
      return CirclePoly.new(p.coeffs).evaluate(d);
    }
    static eval_at_point() { return QM31.one(); }
    static extend() { return poly; }
  }
  class CustomEval extends CircleEvaluation<CpuBackend, M31> {
    static precomputeTwiddles() { return computed; }
    static interpolate(_ev: unknown, tw: unknown) { events.push(tw); return poly; }
    static to_cpu(xs: M31[]) { return xs.slice().reverse(); }
  }
  const poly = new CustomPoly([M31.zero(), M31.one()]);
  expect(poly.evalAtPoint(domain.at(0))).toEqual(QM31.one());
  expect(poly.extend(3)).toBe(poly);
  poly.evaluate(domain);
  poly.evaluateWithTwiddles(domain, provided);
  const xs = [1,2,3,4].map(x => M31.from(x));
  const ev = new CustomEval(domain, xs);
  expect(ev.toCpu().values).toEqual(xs.slice().reverse());
  const reversed = ev.bitReverse();
  expect(reversed.interpolate()).toBe(poly);
  expect(reversed.interpolateWithTwiddles(provided)).toBe(poly);
  expect(events).toEqual([computed, provided, computed, provided]);
});
