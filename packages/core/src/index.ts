export const greet = (name: string): string => {
  return `Hello, ${name}!`;
};

export const sum = (a: number, b: number): number => {
  return a + b;
};

// Expose the polynomial utilities as part of the public API
export * from "./poly";
export * from "./circle";
export * from "./fields";

// Export CPU backend lookups
export * from "./backend/cpu/lookups";

// Export new constraint framework and examples
export * from './constraint_framework';
export * from './examples/fibonacci';

export { CanonicCoset, CircleDomain } from './poly/circle';
export { proveBatch,verifyBatch, verifyBatchOrThrow,prove, verify, verifyOrThrow, traceCommitment } from './stark';
export type { BatchProof,PublicTerm,Air, Row, Expr, Options as StarkOptions } from './stark';
export { Mle } from './lookups/mle';
export type { Layer as GkrLayer } from './lookups/gkr_prover';
export { proveGkr,verifyGkr,verifyGkrOrThrow,encodeGkr,decodeGkr } from './lookups/batch';
export { enableProverKernels,disableProverKernels } from './stark/accelerator';
export { createProver, type DeviceOptions } from './stark/webgpu';
