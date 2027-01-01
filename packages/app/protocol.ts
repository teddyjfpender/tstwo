/** One worker handles one fixture and backend. Only its first proof is cold. */
export type Backend = 'simd' | 'parallel' | 'webgpu';
export type Lanes = 1 | 2 | 4 | 8;

export interface BenchmarkRequest {
  id: string;
  backend: Backend;
  lanes: Lanes;
  runs: number;
}

export interface BenchmarkResult {
  type: 'result';
  run: number;
  lanes: Lanes;
  /** A large input is a sequence of separately verified proofs. */
  parts?: number;
  vmMs: number;
  proveMs: number;
  verifyMs: number;
  steps: number;
  sha256: string;
  bytes: number;
  upload: number;
  readback: number;
  adapter?: string;
}

export type WorkerMessage =
  | { type: 'progress'; stage: string; run: number; part?: number }
  | BenchmarkResult
  | { type: 'done' }
  | { type: 'error'; message: string };

export type ProofDigest = Pick<BenchmarkResult, 'bytes' | 'sha256'>;

/** Generated sizes use the first replay-verified proof as the reference for warm runs. */
export function proofDigestCheck(pinned: ProofDigest | undefined) {
  let reference = pinned;
  return (actual: ProofDigest) => {
    if (!reference) reference = actual;
    else if (actual.bytes !== reference.bytes || actual.sha256 !== reference.sha256)
      throw Error(pinned ? 'The proof differs from the pinned Rust reference' : 'The proof changed across runs');
  };
}

export function checkRequest({ id, backend, lanes, runs }: BenchmarkRequest) {
  if (!id || !Number.isSafeInteger(runs) || runs < 1) throw Error('Invalid benchmark request');
  if (!['simd', 'parallel', 'webgpu'].includes(backend) || ![1, 2, 4, 8].includes(lanes) ||
      (backend === 'simd' && lanes !== 1) || (backend === 'parallel' && lanes === 1))
    throw Error('Invalid backend or SIMD lane count');
}

/** Require the browser to confirm that the actual selected device is hardware. */
export function hardwareLabel(adapter: {
  info?: { vendor: string; architecture: string; description: string; isFallbackAdapter?: boolean };
  isFallbackAdapter?: boolean;
}) {
  const info = adapter.info;
  const label = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(' ');
  if ((info?.isFallbackAdapter ?? adapter.isFallbackAdapter) !== false ||
      /swiftshader|llvmpipe|lavapipe|software/i.test(label))
    throw Error('A hardware WebGPU adapter is required');
  return label || 'Hardware WebGPU';
}

type Counters = {
  trees: number;
  transforms: number;
  failures: number;
  uploadBytes: number;
  readBytes: number;
};

/** Session counters accumulate across warm calls. Report each proof independently. */
export function transfers(backend: Backend, before: Counters, after: Counters) {
  const upload = after.uploadBytes - before.uploadBytes;
  const readback = after.readBytes - before.readBytes;
  const trees = after.trees - before.trees;
  const transforms = after.transforms - before.transforms;
  if (after.failures !== before.failures) throw Error('WebGPU dispatch failed');
  if (backend === 'webgpu') {
    if (!trees || !transforms) throw Error('The proof did not exercise the requested WebGPU backend');
  } else if (trees || transforms || upload || readback) throw Error('Unexpected GPU work in a CPU benchmark');
  return { upload, readback };
}
