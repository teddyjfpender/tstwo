import { createProver, verifyOrThrow, verifyBatchOrThrow } from '../packages/core/src/compact';
import { cases } from '../test-equivalence/stark/cases';
import { mixed, state } from '../test-equivalence/stark/batches';

export async function smoke(vectors: Record<string, string>, required = true, lowMemory = false) {
  const gpu = await createProver({ threshold: 1, required, lowMemory });
  const results: Record<string, number> = {};
  function compare(name: string, proof: Uint8Array) {
    const expected = atob(vectors[name]!);
    if (expected.length !== proof.length || !proof.every((x, i) => x === expected.charCodeAt(i)))
      throw Error(name + ' differs from Rust');
    results[name] = proof.length;
  }
  try {
    for (const { name, air, trace, config, preprocessed } of cases()) {
      const proof = await gpu.prove(air, trace, config, preprocessed);
      verifyOrThrow(air, proof, config);
      compare(name, proof);
    }
    for (const [name, build] of [['mixed', mixed], ['state', state]] as const) {
      const { airs, trace, config } = build();
      const batch = await gpu.proveBatch(airs, trace, config);
      verifyBatchOrThrow(airs, batch, config);
      compare(name, batch.proof);
      if (name === 'state') {
        const claims = new DataView(new ArrayBuffer(batch.claimedSums.length * 16));
        batch.claimedSums.flat().forEach((v, i) => claims.setUint32(i * 4, v, true));
        compare('state.claims', new Uint8Array(claims.buffer));
      }
    }
    if (required && (!gpu.stats.trees || !gpu.stats.transforms || gpu.stats.failures))
      throw Error('GPU paths missing');
    return { results, ...gpu.stats };
  } finally { gpu.close(); }
}
Object.assign(globalThis, { suite: { smoke } });
