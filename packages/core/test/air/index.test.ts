import { expect, test } from 'bun:test';
import { CanonicCoset, QM31, WideFibonacciComponent, generateTestTrace } from '../../index';
import { Trace } from '../../src/air';
import { DomainEvaluationAccumulator, PointEvaluationAccumulator } from '../../src/air/accumulator';
import { CpuBackend } from '../../src/backend/cpu';
import { TreeVec } from '../../src/pcs/utils';

test('trace shapes agree per tree, including empty trees', () => {
  const values = generateTestTrace(2).slice(0, 3);
  const evals = TreeVec.new([[], values.slice(0,1), values.slice(1)]);
  const polys = evals.map(cols => cols.map(c => c.interpolate()));
  const trace = Trace.create(polys, evals);
  expect(trace.evals.get(2)).toEqual(values.slice(1));
  expect(trace.polys.get(0)).toEqual([]);
  expect(() => Trace.create(polys, TreeVec.new([values]))).toThrow('tree structure');
  expect(() => Trace.create(polys, TreeVec.new([[], values, []]))).toThrow('column structure');
});

test('Fibonacci composition agrees with pointwise constraint quotients outside the trace', () => {
  const wide = WideFibonacciComponent.create(3, 6);
  const component = wide.getComponent();
  const cols = generateTestTrace(3).slice(0, 6);
  const polys = cols.map(c => c.interpolate());
  const trace = Trace.create(TreeVec.new([[], polys]), TreeVec.new([[], cols]));
  const alpha = QM31.from_u32_unchecked(3, 5, 7, 11);
  const degree = wide.maxConstraintLogDegreeBound();
  expect(wide.traceLogDegreeBounds().get(1)).toEqual(Array(6).fill(3));
  expect(wide.nConstraints()).toBe(component.nConstraints());
  expect(wide.getEvaluator().getSequenceLength()).toBe(cols.length);
  const acc = DomainEvaluationAccumulator.new(alpha, degree, wide.nConstraints(), new CpuBackend());
  component.evaluateConstraintQuotientsOnDomain(trace, acc);
  const poly = acc.finalize();
  for (const i of [0, 3, 17]) {
    const point = CanonicCoset.new(degree + 1).circleDomain().at(i).intoEf(QM31.from);
    const atPoint = PointEvaluationAccumulator.new(alpha);
    const mask = component.maskPoints(point).map(tree =>
      tree.map((points, j) => points.map(p => polys[j]!.evalAtPoint(p))));
    component.evaluateConstraintQuotientsAtPoint(point, mask, atPoint);
    expect(atPoint.finalize()).toEqual(poly.evalAtPoint(point));
  }
});
