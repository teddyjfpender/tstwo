import { prove, verifyOrThrow, WideFibonacciEval } from '@tstwo/core';

const air = WideFibonacciEval.create(4, 3);
const trace = [2, 3, 13].map(v => new Uint32Array(16).fill(v));
const config = { queries: 3, logBlowup: 1, logLast: 0, powBits: 0 };
const proof = prove(air, trace, config);
verifyOrThrow(air, proof, config);
console.log(`Verified ${proof.length} bytes`);
