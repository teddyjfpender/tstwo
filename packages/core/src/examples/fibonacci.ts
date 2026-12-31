import type { Air, Row } from '../stark/air';

export class WideFibonacciEval implements Air {
  constructor(
    private logNRows: number,
    private sequenceLength: number = 100
  ) {
    if (logNRows < 0) {
      throw new Error('WideFibonacciEval: logNRows must be non-negative');
    }
    if (sequenceLength < 2) {
      throw new Error('WideFibonacciEval: sequenceLength must be at least 2');
    }
  }
  static create(logNRows: number, sequenceLength: number = 100): WideFibonacciEval {
    return new WideFibonacciEval(logNRows, sequenceLength);
  }
  logSize(): number {
    return this.logNRows;
  }
  maxConstraintLogDegreeBound(): number {
    return this.logNRows + 1;
  }
  evaluate(evaluator: Row) {
    let a = evaluator.nextTraceMask();
    let b = evaluator.nextTraceMask();
    for (let i = 2; i < this.sequenceLength; i++) {
      const c = evaluator.nextTraceMask();
      const constraint = c.sub(a.square().add(b.square()));
      evaluator.addConstraint(constraint);
      a = b;
      b = c;
    }
    return evaluator;
  }
}
