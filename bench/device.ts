import { createProver, enableProverKernels, prove, verifyOrThrow } from '../packages/core/src/compact';
import { fib } from '../test-equivalence/stark/cases';

// Run in a dedicated worker. Include dispatch, packing and readback in wall time.
onmessage = async ({data}) => {
  try {
    const { runs = 9, log = 14 } = data;
    const { air, trace, config } = fib('device', log, 8,
      { powBits: 8, logLast: 3, logBlowup: 2, queries: 18 });
    enableProverKernels(new Uint8Array(await (await fetch('../stwo.wasm')).arrayBuffer()));
    const gpu = await createProver({ required: true, lowMemory: data.lowMemory });
    const times = { simd: [] as number[], webgpu: [] as number[] };
    try {
      const reference = prove(air, trace, config);
      for (let i = -2; i < runs; i++) {
        for (const useGPU of (i & 1) ? [true,false] : [false,true]) {
          const start = performance.now();
          const proof = useGPU ? await gpu.prove(air, trace, config) : prove(air, trace, config);
          const elapsed = performance.now() - start;
          verifyOrThrow(air, proof, config);
          if (proof.length !== reference.length || !proof.every((v,j) => reference[j] === v))
            throw Error('SIMD and GPU proofs differ');
          if (i >= 0) times[useGPU ? 'webgpu' : 'simd'].push(elapsed);
        }
      }
      if (!gpu.stats.trees || !gpu.stats.transforms) throw Error('increase log to exercise GPU');
      postMessage({ log, lowMemory: data.lowMemory, times, stats: gpu.stats, bytes: reference.length });
    } finally { gpu.close(); }
  } catch (e) { postMessage({ error: String(e) }); }
};
