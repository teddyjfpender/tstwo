import { addM31, mulM31, prove, traceCommitment, verifyOrThrow, type Air } from '../../../packages/core/index';
const defaults = { col1_val0: 1, col1_val1: 7, col2_val0: 5, col2_val1: 11 };
const component: Air = {
  logSize: () => 4,
  maxConstraintLogDegreeBound: () => 5,
  evaluate(row) {
    const a = row.nextTraceMask(), b = row.nextTraceMask(), c = row.nextTraceMask();
    row.addConstraint(a.mul(b).add(a).sub(c));
  },
};

export function provingAnAir(input = defaults) {
  const a = new Uint32Array(16), b = new Uint32Array(16);
  a.set([input.col1_val0, input.col1_val1]);
  b.set([input.col2_val0, input.col2_val1]);
  const columns = [a, b, a.map((x, i) => addM31(mulM31(x, b[i]!), x))];
  const options = { powBits: 5, logBlowup: 1, logLast: 0, queries: 3,
    mixLogSize: true, traceRoot: traceCommitment(columns, 1) };
  const proof = prove(component, columns, options);
  verifyOrThrow(component, proof, options);
  return { columns, component, proof, options };
}

if (import.meta.main) console.log('Verified spreadsheet proof (%d bytes)', provingAnAir().proof.length);
