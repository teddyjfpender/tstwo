import { prove, createProver, verifyOrThrow, verifyBatchOrThrow } from '../packages/core/src/compact';
import { cases, fib } from '../test-equivalence/stark/cases';
import { mixed, state } from '../test-equivalence/stark/batches';
import { Domain, zero } from '../packages/core/src/stark/math';
import { commitTree, extend, run, tryArithmetic, type Plan } from '../packages/core/src/stark/plan';
import type { Rows } from '../packages/core/src/stark/merkle';

// A real WebGPU device with an advertised capacity of one column. The kernels
// still execute on the adapter, while larger jobs must hydrate their inputs.
async function residency(gpu: Awaited<ReturnType<typeof createProver>>) {
  const to = new Domain(16), n = to.x.length;
  function* mixedColumns(): Plan<Uint8Array> {
    const v = (yield* extend({ columns: [Uint32Array.of(3)], to })).evals[0]!;
    const host = new Uint32Array(n).fill(4);
    const rows: Rows = new Map([[16, (i: number) => [v[i]!, host[i]!]]]);
    rows.columns = new Map([[16, [v, host]]]);
    return (yield* commitTree(16, rows)).root;
  }
  const root = await gpu.schedule(mixedColumns(), true);
  const expected = run(mixedColumns());
  if (!expected.every((v, i) => root[i] === v)) throw Error('mixed tree mismatch');

  function* spill(): Plan<void> {
    const v = (yield* extend({ columns: [Uint32Array.of(7)], to })).evals[0]!;
    const tiny = new Domain(2), out = new Uint32Array(16);
    yield* commitTree(3, new Map(), 'blake2s', 2);
    yield* extend({ columns: [Uint32Array.of(1)], to: tiny });
    const axes = { n: 4, x: tiny.x, y: tiny.y, out };
    if (yield* tryArithmetic({ ...axes, kind: 'quotient', groups: [], cols: [] }))
      throw Error('small quotient bypassed CPU');
    if (yield* tryArithmetic({ ...axes, kind: 'fold', line: out, circle: out, alpha: zero,
        alpha2: zero, hasCircle: false, frontier: new Uint8Array() }))
      throw Error('small fold bypassed CPU');
    if (yield* tryArithmetic({ kind: 'sum', src: v, dst: new Uint32Array(n) }))
      throw Error('oversized sum bypassed CPU');
    if (!v.every(x => x === 7)) throw Error('lost resident column on fallback');
  }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw Error('missing test adapter');
  const device = await adapter.requestDevice();
  Object.defineProperty(device.limits, 'maxStorageBufferBindingSize', { value: 4 * n });
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: {
    requestAdapter: async () => ({ requestDevice: async () => device }),
  } });
  try {
    const limited = await createProver({ required: true });
    try {
      await limited.schedule(spill(), true);
      if (limited.stats.readByStage[6] !== 4 * n) throw Error('expected exactly one spill');
    } finally { limited.close(); }
  } finally { Reflect.deleteProperty(navigator, 'gpu'); }
}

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
    if (required && !lowMemory) {
      await residency(gpu);
      const { air, trace, config } = fib('resident', 15, 3, {
        logBlowup: 1, logLast: 0, powBits: 0, queries: 7,
      });
      const cpu = prove(air, trace, config);
      const actual = await gpu.prove(air, trace, config);
      verifyOrThrow(air, actual, config);
      if (cpu.length !== actual.length || !actual.every((x, i) => x === cpu[i]))
        throw Error('resident proof differs from CPU');
      if (!gpu.stats.quotient || !gpu.stats.fold || !gpu.stats.deviceCopies || !gpu.stats.readByStage[7])
        throw Error('resident stages missing');
    }
    if (required && (!gpu.stats.trees || !gpu.stats.transforms || gpu.stats.failures))
      throw Error('GPU paths missing');
    return { results, ...gpu.stats };
  } finally { gpu.close(); }
}
Object.assign(globalThis, { suite: { smoke } });
