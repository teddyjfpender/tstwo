/**
 * Low-level contract for protocol frontends in this workspace. Keep these
 * exports explicit. A frontend supplies its own statement, transcript order
 * and AIR checks, including when it delegates PCS verification to core.
 */
export { P, addM31, subM31, mulM31 } from './fields/m31';
export { prime, poseidonSmall } from './channel/hades';
export { Blake2sChannel } from './channel/blake2';
export { SIGMA, compress } from './vcs/blake2s_ref';
export {
  Domain,
  type Q,
  box,
  check,
  equal,
  inv,
  inverse,
  minus,
  one,
  plus,
  randomPoint,
  times,
  unbox,
  zero,
} from './stark/math';
export { compile, type Expr } from './stark/air';
export { type Proof, encode, decode } from './stark/codec';
export { draw, mix, grindPlan } from './stark/transcript';
export type { LayerStore } from './stark/merkle';
export { batches, interactionMasks, type drawRelations } from './stark/logup';
export { Tree, type Rows } from './stark/merkle';
export { run, extend, type SparseColumns } from './stark/plan';
export { layoutPlan, checkSamples, verifyOpenings, type Col } from './stark';
// The Node preprocessing workers use the same SIMD state without loading WGSL.
export { enableProverKernels, hashPacked, setHashBatch } from './stark/accelerator';
