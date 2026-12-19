import { type Air, type StarkOptions, P, QM31, M31 } from '../../packages/core/index';
import { circleIndex } from '../../packages/core/src/stark/logup';
import { fib } from './cases';
import { Mle } from '../../packages/core/src/lookups/mle';
import type { Layer } from '../../packages/core/src/lookups/gkr_prover';

export function mixed() {
  const config = { powBits: 4, logLast: 1, logBlowup: 2, queries: 15 };
  const parts = [5, 8, 6, 5].map((l) => fib('mixed', l, 4, config));
  return { airs: parts.map((p) => p.air), trace: parts.flatMap((p) => p.trace), config };
}
export function state() {
  const trace: Uint32Array[] = [],
    airs: Air[] = [];
  const pos = [17, 12],
    initial = [...pos];
  for (let dim = 0; dim < 2; dim++) {
    const log = 7 - dim;
    const cols = pos.map((v) => new Uint32Array(2 ** log).fill(v));
    for (let i = 0; i < 2 ** log; i++) cols[dim]![circleIndex(i, log)] = pos[dim]! + i;
    trace.push(...cols);
    pos[dim]! += 2 ** log;
    airs.push({
      logSize: () => log,
      maxConstraintLogDegreeBound: () => log + 1,
      evaluate(r) {
        const current = [r.nextTraceMask(), r.nextTraceMask()];
        const next = current.slice();
        next[dim] = current[dim]!.add(r.constant(1));
        r.addRelation('state', current, r.constant(1));
        r.addRelation('state', next, r.constant(P - 1));
      },
    });
  }
  const config: StarkOptions = {
    powBits: 5,
    logLast: 1,
    logBlowup: 2,
    queries: 12,
    mixLogSize: true,
    mixConfig: true,
    publicLookups: [
      { id: 'state', values: initial, multiplicity: 1 },
      { id: 'state', values: pos, multiplicity: P - 1 },
    ],
  };
  return { airs, trace, config };
}
export function gkrInputs(): Layer[] {
  const col = (n: number, s: number) =>
    new Mle(Array.from({ length: n }, (_, i) => QM31.from_u32_unchecked(s + i, i + 2, 5, 9)));
  return [
    { type: 'GrandProduct', data: col(32, 2) },
    { type: 'LogUpGeneric', numerators: col(8, 8), denominators: col(8, 91) },
    { type: 'LogUpSingles', denominators: col(16, 21) },
    {
      type: 'LogUpMultiplicities',
      numerators: new Mle(Array.from({ length: 16 }, (_, i) => M31.from(i))),
      denominators: col(16, 48),
    },
  ];
}
