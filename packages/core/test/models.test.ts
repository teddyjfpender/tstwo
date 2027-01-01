import { expect, test } from 'bun:test';
import { M31, CM31, QM31, WideFibonacciEval, prove, verify } from '../index';
import { CpuMleOps } from '../src/backend/cpu/lookups';
import { Expr, compile } from '../src/stark/air';
import type { Q } from '../src/stark/math';

test('field boundary contracts and mixed-field operations', () => {
  for (const bad of [-1, 0.5]) {
    expect(() => M31.partialReduce(bad)).toThrow();
    expect(() => M31.reduce(bad)).toThrow();
    expect(() => M31.from_u32_unchecked(bad)).toThrow();
    expect(() => M31.one().pow(bad)).toThrow();
  }
  expect(() => M31.reduce(-1n)).toThrow();
  expect(() => M31.from(0.5)).toThrow();
  expect(CM31.zero().double()).toEqual(CM31.zero());
  const x = QM31.from_u32_unchecked(2,4,6,8);
  expect(QM31.fromUnchecked(2, 4, 6, 8).mul(M31.from(2))).toEqual(x.double());
  expect(x.mulCM31(CM31.one())).toEqual(x);
  expect(CpuMleOps.createMultivariatePolyOracle([x]).evalAtPoint([])).toEqual(x);
});

test('AIR expressions are immutable and invalid dimensions fail early', () => {
  const air = compile(WideFibonacciEval.create(4, 3));
  for (const delta of [0, 1])
    expect(air.secure([[[2, 0, 0, 0]], [[3, 0, 0, 0]], [[13 + delta, 0, 0, 0]]])).toEqual([[delta, 0, 0, 0]]);
  const expr = new Expr([], 0, 1);
  expect(expr.clone()).toBe(expr);
  expect(() => new WideFibonacciEval(-1)).toThrow();
  expect(() => new WideFibonacciEval(2,1)).toThrow();
});

test('packed AIR registers agree with the extension-field evaluator after public column remapping', () => {
  const program = compile({
    logSize: () => 5,
    maxConstraintLogDegreeBound: () => 6,
    evaluate(row) {
      const [x, y] = row.nextMask([-1, 0]);
      const fixed = row.preprocessed('fixed');
      row.addConstraint(x!.mul(y!).add(row.constant(17)).sub(fixed));
      row.addConstraint(row.nextTraceMask().sub(row.preprocessed('fixed')));
    },
  });
  for (const value of [0, 1, 17, 0x7ffffffe]) {
    const samples = [[value], [0x7ffffffe, value], [3]];
    const base = program.base((col, mask) => samples[col]![mask]!);
    const secure = program.secureRegs(samples.map(col => col.map((x): Q => [x, 0, 0, 0])));
    expect(Array.from(base, x => [x, 0, 0, 0])).toEqual(secure);
  }
});

test('packed quotient and final FRI layer verify at the packing threshold', () => {
  const air = WideFibonacciEval.create(12, 4);
  const trace = Array.from({ length: 4 }, () => new Uint32Array(4096));
  const cfg = { powBits: 0, logLast: 10, logBlowup: 4, queries: 3 };
  expect(verify(air, prove(air, trace, cfg), cfg)).toBeTrue();
}, 60000);
