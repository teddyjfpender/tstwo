export { prove, proveBatch, verify, verifyBatch, verifyOrThrow, verifyBatchOrThrow, traceCommitment } from './stark';
export type { Air, Row, Expr, BatchProof, PublicTerm, Options as StarkOptions } from './stark';
export { createProver, type DeviceOptions } from './stark/webgpu';
export { enableProverKernels, enableParallelKernels, disableProverKernels } from './stark/accelerator';
