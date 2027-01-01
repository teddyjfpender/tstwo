// Run after build:core with plain Node. Typecheck the same public declarations
// under both browser bundler and NodeNext resolution, without Bun conditions.
import * as core from '@tstwo/core';
import * as compact from '@tstwo/core/compact';
import * as verifier from '@tstwo/core/verify';
import * as protocol from '@tstwo/core/protocol';
import * as gpu from '@tstwo/core/protocol/webgpu';

if (core.enableProverKernels !== protocol.enableProverKernels ||
    core.prove !== compact.prove || compact.createProver !== gpu.createProver ||
    core.verifyOrThrow !== verifier.verifyOrThrow)
  throw Error('duplicate prover modules in the ESM distribution');
if ('createProver' in verifier || 'prove' in verifier || 'verifyOpenings' in core || 'createProverWithTables' in compact)
  throw Error('unexpected public export');

/** @type {import('@tstwo/core/verify').Air} */
const air = {
  logSize: () => 4,
  maxConstraintLogDegreeBound: () => 5,
  evaluate(row) {
    const x = row.nextTraceMask();
    row.addConstraint(x.square().sub(row.nextTraceMask()));
  },
};
const config = { powBits: 0, logBlowup: 1, queries: 3, logLast: 0 };
const xs = Uint32Array.from({ length: 16 }, (_, i) => i);
const proof = compact.prove(air, [xs, xs.map(x => x * x)], config);
verifier.verifyOrThrow(air, proof, config);
