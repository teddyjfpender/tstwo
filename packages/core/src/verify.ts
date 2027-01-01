/** Verification only. This entry point has no WebGPU or Cairo dependency. */
export { verify, verifyBatch, verifyBatchOrThrow, verifyOrThrow } from './stark/verify';
export type { Air, Row, Expr } from './stark/air';
export type { Options as StarkOptions } from './stark/layout';
export type { PublicTerm } from './stark/logup';
export type { BatchProof } from './stark/prover';
