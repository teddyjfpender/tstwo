import { expect, test } from 'bun:test';
import { M31, CM31, QM31, CirclePoint, CirclePointIndex, Coset, M31_CIRCLE_GEN,
  LineDomain, LinePoly, LineEvaluation, lineDomainFromCircleDomain, CanonicCoset,
  CircleEvaluation, SecureEvaluation, SecureCirclePoly, CirclePoly, fold, CpuMleOps,
  fibonacciConstraintEvaluator, WideFibonacciEval, FrameworkComponent, prove, verify, greet, sum } from '../index';
import { TreeVec } from '../src/pcs/utils';
import { CpuBackend, CpuColumn } from '../src/backend/cpu';
import { DefaultColumnOps } from '../src/poly/circle/evaluation';
import { SecureColumnByCoords } from '../src/fields/secure_columns';
import { Expr } from '../src/stark/air';

test('TreeVec operations follow a plain array model, including snapshot isolation', () => {
  expect(() => Reflect.construct(TreeVec, [null])).toThrow("must be an array");
  const tree = TreeVec.empty<number>(), model: number[] = [];
  expect(tree.isEmpty()).toBeTrue();
  for (let i = 0; i < 13; i++) {
    tree.push(i);
    model.push(i);
    const snapshot = tree.asRef();
    const j = i >>> 1;
    tree.set(j, -i);
    model[j] = -i;
    expect([...tree]).toEqual(model);
    expect(tree.zipEq(snapshot).toArray()).toEqual(model.map((v,k) => [v, snapshot.get(k)]));
    expect(tree.zip(TreeVec.new([i])).toArray()).toEqual([[model[0]!, i]]);
  }
  expect(() => tree.zipEq(TreeVec.empty())).toThrow('length mismatch');
  expect(() => tree.set(-1, 5)).toThrow('bounds');
  expect(() => tree.get(model.length)).toThrow('bounds');
});

test('circle arithmetic agrees with repeated addition and index arithmetic', () => {
  const g = M31_CIRCLE_GEN, zero = CirclePoint.zero(M31);
  let p = zero;
  for (let i = 0; i < 9; i++) {
    expect(g.mul_signed(i,M31)).toEqual(p);
    expect(g.mul_signed(-i,M31)).toEqual(zero.sub(p));
    expect(p.complexConjugate()).toEqual(p);
    expect(p.antipode().antipode()).toEqual(p);
    const index = new CirclePointIndex(2*i);
    expect(index.half().to_point()).toEqual(p);
    expect(index.sub(index.half()).to_point()).toEqual(p);
    p = p.add(g);
  }
  const coset = Coset.odds(5);
  expect(coset.repeated_double(3).is_doubling_of(coset)).toBeTrue();
  expect(() => CirclePointIndex.generator().half()).toThrow('even');
});

test('line coefficients round trip between orderings and agree with constant interpolation', () => {
  const domain = CanonicCoset.new(4).circleDomain(), line = lineDomainFromCircleDomain(domain);
  expect(line.log_size()).toBe(3);
  expect([...line]).toEqual(Array.from({length:8}, (_, i) => line.at(i)));
  expect(domain.index_at(2)).toEqual(domain.indexAt(2));
  const ordered = Array.from({length:8}, (_, i) => QM31.from(M31.from(i)));
  const p = LinePoly.from_ordered_coefficients(ordered);
  expect(p.into_ordered_coefficients()).toEqual(ordered);
  expect(p.getCoeffs()).toEqual([0,4,2,6,1,5,3,7].map(i => ordered[i]!));
  const short = SecureColumnByCoords.from(ordered);
  const borrowed = LineEvaluation.new(line, short);
  short.columns.forEach(c => { c.length = 4; });
  expect(() => borrowed.interpolate()).toThrow("length");
  const sparse = Object.assign(SecureColumnByCoords.from(ordered), { to_vec: () => new Array<QM31>(8) });
  expect(() => LineEvaluation.new(line, sparse).interpolate()).toThrow("Undefined");
  const z = LineEvaluation.new_zero(line).to_cpu();
  expect(z.len()).toEqual(line.size());
  expect(z.domain()).toEqual(line);
  expect(z.interpolate().getCoeffs()).toEqual(Array(8).fill(QM31.zero()));
  expect(() => LinePoly.new(ordered.slice(1))).toThrow();
  expect(() => LineEvaluation.new(line, ordered.slice(1))).toThrow();
  for (const n of [1, 3]) expect(() => LineDomain.new(Coset.odds(n))).toThrow('unique');
});

test('coordinate-polynomial views preserve field values and domain ordering', () => {
  const domain = CanonicCoset.new(2).circleDomain();
  const values = [0,1,2,3].map(i => M31.from(i));
  const evaluation = CircleEvaluation.new(domain, values, new DefaultColumnOps<M31>());
  expect(evaluation.bitReverse().deref()).toEqual([values[0]!,values[2]!,values[1]!,values[3]!]);
  const p = CirclePoly.new(values), secure = new SecureCirclePoly([p,p,p,p]);
  expect(secure.logSize()).toBe(p.log_size());
  expect(secure.intoCoordinatePolys()).toEqual([p,p,p,p]);
  const coords = SecureColumnByCoords.from(values.map(QM31.from));
  expect(SecureEvaluation.new(domain, coords).values.to_vec()).toEqual(values.map(QM31.from));
  expect(() => SecureEvaluation.new(domain, SecureColumnByCoords.zeros(1))).toThrow('size');
  const c = new CpuColumn(values);
  expect(() => c.zeros(1)).toThrow('factory');
  expect(() => c.uninitialized(1)).toThrow('factory');
  const external = { toCpu: () => values.slice(), set: (i: number,v: M31) => c.set(i,v),
    zeros: c.zeros, uninitialized: c.uninitialized, len: () => 4, at: (i:number) => c.at(i), isEmpty: () => false };
  new CpuBackend().bitReverseColumn(external);
  expect(c.toCpu()).toEqual(evaluation.bitReverse().values);
});

test('field boundary contracts and mixed-field operations', () => {
  for (const bad of [-1, 0.5]) {
    expect(() => M31.partialReduce(bad)).toThrow();
    expect(() => M31.reduce(bad)).toThrow();
    expect(() => M31.from_u32_unchecked(bad)).toThrow();
    expect(() => M31.one().pow(bad)).toThrow();
  }
  expect(() => M31.reduce(-1n)).toThrow();
  expect(() => M31.from(0.5)).toThrow();
  expect(() => fold([CM31.one()], [QM31.one()])).toThrow('length');
  expect(() => fold([CM31.one(),CM31.one()], new Array<QM31>(1))).toThrow('factor');
  expect(CM31.zero().double()).toEqual(CM31.zero());
  const x = QM31.from_u32_unchecked(2,4,6,8);
  expect(x.mulCM31(CM31.one())).toEqual(x);
  expect(CpuMleOps.createMultivariatePolyOracle([x]).evalAtPoint([])).toEqual(x);
});

test('framework exposes evaluator, claims and preprocessing without sharing mutable expressions', () => {
  const air = fibonacciConstraintEvaluator(4);
  const component = FrameworkComponent.create(air, QM31.one(), undefined, [2]);
  expect(component.preprocessedColumnIndices()).toEqual([2]);
  expect(component.getClaimedSum()).toEqual(QM31.one());
  const expr = new Expr([], 0, 1);
  expect(expr.clone()).toBe(expr);
  expect(() => new WideFibonacciEval(-1)).toThrow();
  expect(() => new WideFibonacciEval(2,1)).toThrow();
  expect(() => Reflect.apply(FrameworkComponent.create, null, [null, QM31.one()])).toThrow('evaluator');
  expect(() => Reflect.apply(FrameworkComponent.create, null, [air, null])).toThrow('claimedSum');
  expect(greet(String(sum(2,3)))).toBe('Hello, 5!');
});

test('packed quotient and final FRI layer verify at the packing threshold', () => {
  const air = WideFibonacciEval.create(12, 4);
  const trace = Array.from({ length: 4 }, () => new Uint32Array(4096));
  const cfg = { powBits: 0, logLast: 10, logBlowup: 4, queries: 3 };
  expect(verify(air, prove(air, trace, cfg), cfg)).toBeTrue();
}, 60000);
