import { traceCommitment } from '../../packages/core/src/stark';
import { WideFibonacciEval } from '../../packages/core/src/examples/fibonacci';
import { addM31, mulM31 } from '../../packages/core/src/fields/m31';
import type { Air, Options } from '../../packages/core/src/stark';

export interface Case {
  preprocessed?: Uint32Array[];
  name: string;
  air: Air;
  trace: Uint32Array[];
  config: Options;
}
const defaults = { powBits: 5, logLast: 0, logBlowup: 1, queries: 3 };
export function fib(name: string, log: number, width: number, config: Options): Case {
  const trace = Array.from({ length: width }, () => new Uint32Array(2 ** log));
  for (let i = 0; i < 2 ** log; i++) {
    let a = 1,
      b = i;
    for (const col of trace) {
      col[i] = a;
      [a, b] = [b, addM31(mulM31(a, a), mulM31(b, b))];
    }
  }
  return { name, air: WideFibonacciEval.create(log, width), trace, config };
}
export function shift(): Case {
  const air: Air = {
    logSize: () => 6,
    maxConstraintLogDegreeBound: () => 8,
    evaluate(row) {
      const [prev, here, next] = row.nextMask([-1, 0, 1]);
      row.addConstraint(prev!.mul(here!).mul(next!).sub(row.nextTraceMask()));
    },
  };
  const a = new Uint32Array(64),
    b = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    const j = Number.parseInt(i.toString(2).padStart(6, '0').split('').reverse().join(''), 2);
    const x = j < 32 ? 2 * j : 127 - 2 * j;
    a[i] = x + 1;
    b[i] = (((x + 63) % 64) + 1) * (x + 1) * (((x + 1) % 64) + 1);
  }
  return {
    name: 'shift',
    air,
    trace: [a, b],
    config: { powBits: 0, logLast: 1, logBlowup: 1, queries: 12 },
  };
}
export function cases(): Case[] {
  const trace = [
    [1, 7],
    [5, 11],
    [6, 84],
  ].map((v) => {
    const a = new Uint32Array(16);
    a.set(v);
    return a;
  });
  const air: Air = {
    logSize: () => 4,
    maxConstraintLogDegreeBound: () => 5,
    evaluate(r) {
      const a = r.nextTraceMask(),
        b = r.nextTraceMask(),
        c = r.nextTraceMask();
      r.addConstraint(a.mul(b).add(a).sub(c));
    },
  };
  const indices = Uint32Array.from({ length: 64 }, (_, i) => i);
  const fixed: Case = {
    name: 'fixed',
    air: {
      logSize: () => 6,
      maxConstraintLogDegreeBound: () => 7,
      evaluate(r) {
        r.addConstraint(r.preprocessed('index').mul(r.nextTraceMask()).sub(r.nextTraceMask()));
      },
    },
    trace: [new Uint32Array(64).fill(1), indices],
    preprocessed: [indices],
    config: {
      powBits: 5,
      logLast: 0,
      logBlowup: 2,
      queries: 7,
      preprocessedRoot: traceCommitment([indices], 2),
    },
  };
  return [
    { name: 'sheet', air, trace, config: { ...defaults, mixLogSize: true } },
    shift(),
    fib('poseidon', 4, 5, { hash: 'poseidon252', powBits: 3, logLast: 1, logBlowup: 1, queries: 9 }),
    fixed,
    fib('wide', 8, 16, { powBits: 8, logLast: 2, logBlowup: 3, queries: 40 }),
    fib('tiny', 4, 4, { powBits: 0, logLast: 2, logBlowup: 1, queries: 50 }),
    fib('fib', 6, 100, defaults),
    fib('large', 10, 8, { powBits: 8, logLast: 3, logBlowup: 2, queries: 18 }),
  ];
}
