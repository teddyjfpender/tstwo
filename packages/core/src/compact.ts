// Standalone STARK surface. The full entry retains GKR, examples, legacy
// column APIs and polynomial utilities for existing consumers.
export { prove, proveBatch, verify, verifyBatch, verifyOrThrow, verifyBatchOrThrow, traceCommitment } from './stark';
export type { Air, Row, Expr, BatchProof, PublicTerm, Options as StarkOptions } from './stark';
export { createProver, type DeviceOptions } from './stark/webgpu';
export { enableProverKernels, disableProverKernels } from './stark/accelerator';
