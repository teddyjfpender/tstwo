import type * as Compact from "../packages/core/src/compact";
import { createProver, enableProverKernels, prove, verifyOrThrow } from '../packages/core/src/compact';
import { fib } from '../test-equivalence/stark/cases';

// Run in a dedicated worker. Include dispatch, packing and readback in wall time.
async function measure({data}: MessageEvent<{runs: number; log: number; lowMemory: boolean}>) {
  try {
    const { runs = 9, log = 14 } = data;
    const { air, trace, config } = fib('device', log, 8,
      { powBits: 8, logLast: 3, logBlowup: 2, queries: 18 });
    const wasm = new Uint8Array(await (await fetch('../stwo.wasm')).arrayBuffer());
    enableProverKernels(wasm);
    const baseline = (globalThis as { baseline?: typeof Compact }).baseline;
    baseline?.enableProverKernels(wasm);
    const before = await baseline?.createProver({ required: true });
    const gpu = await createProver({ required: true, lowMemory: data.lowMemory });
    const variants = {
      simd: () => prove(air, trace, config),
      webgpu: () => gpu.prove(air, trace, config),
      baseline: () => before!.prove(air, trace, config),
    };
    const times: Record<keyof typeof variants, number[]> = { simd: [], webgpu: [], baseline: [] };
    const order: (keyof typeof variants)[] = ['simd', 'webgpu'];
    if (before) order.push('baseline');
    try {
      const reference = prove(air, trace, config);
      for (let i = -2; i < runs; i++) {
        for (const variant of order.reverse()) {
          const start = performance.now();
          const proof = await variants[variant]();
          const elapsed = performance.now() - start;
          verifyOrThrow(air, proof, config);
          if (proof.length !== reference.length || !proof.every((v,j) => reference[j] === v))
            throw Error('SIMD and GPU proofs differ');
          if (i >= 0) times[variant].push(elapsed);
        }
      }
      if (!gpu.stats.trees || !gpu.stats.transforms || gpu.stats.failures) throw Error('increase log to exercise GPU');
      if (before && (!before.stats.trees || !before.stats.transforms || before.stats.failures))
        throw Error('baseline GPU paths missing');
      postMessage({ log, baselineStats: before?.stats, lowMemory: data.lowMemory, times, stats: gpu.stats, bytes: reference.length });
    } finally { gpu.close(); before?.close(); }
  } catch (e) { postMessage({ error: String(e) }); }
}
Object.assign(globalThis, { onmessage: measure });
