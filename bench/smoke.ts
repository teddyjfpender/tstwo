import { prove, createProver, verifyOrThrow, verifyBatchOrThrow } from '../packages/core/src/compact';
import { cases, fib } from '../test-equivalence/stark/cases';
import { mixed, state } from '../test-equivalence/stark/batches';
import { Domain, zero } from '../packages/core/src/stark/math';
import { commitTree, extend, run, tryArithmetic, type Grind, type Plan } from '../packages/core/src/stark/plan';
import { Blake2sChannel } from '../packages/core/src/channel/blake2';
import { grind } from '../packages/core/src/stark/fri';
import { batchPlan, traceCommitment, type Air } from '../packages/core/src/stark';
import { P } from '../packages/core/src/fields/m31';
import type { Rows } from '../packages/core/src/stark/merkle';

// A real WebGPU device with an advertised capacity of one column. The kernels
// still execute on the adapter, while larger jobs must hydrate their inputs.
async function residency(gpu: Awaited<ReturnType<typeof createProver>>) {
  const to = new Domain(16), n = to.size;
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
    if (yield* tryArithmetic({ ...axes, kind: 'quotient', groups: [], cols: [],
        xTwiddles: tiny.forward[1]!, yTwiddles: tiny.forward[0]! }))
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

// Exercise both sides of the local FFT boundary with a reused, nonzero
// arena. Empty columns must not pick up coefficients from earlier jobs.
async function transforms(gpu: Awaited<ReturnType<typeof createProver>>) {
  for (const log of [10, 11]) {
    const from = new Domain(log), to = new Domain(log + 2);
    const dense = Uint32Array.from({ length: from.size }, (_, i) => i * i + 3);
    const empty = new Uint32Array(from.size), partial = new Uint32Array(from.size);
    const rows = [0, 1, from.size >>> 1, from.size - 1];
    for (const i of rows) partial[i] = i + 1;
    await gpu.schedule(extend({ from, to, columns: [dense, dense, dense] }));
    const args = { from, to, columns: [empty, dense, partial] };
    const sparse = new WeakMap([[empty, []], [partial, rows]]);
    const actual = await gpu.schedule(extend({ ...args, sparse }));
    const expected = run(extend(args));
    for (const side of ['coefficients', 'evals'] as const)
      for (const [k, col] of expected[side].entries())
        if (!col.every((x, i) => x === actual[side][k]![i]))
          throw Error('sparse transform mismatch');
  }
}

async function nonces(gpu: Awaited<ReturnType<typeof createProver>>) {
  const ch = Blake2sChannel.create();
  ch.mix_u64(1);
  // Many hits in one batch, then a search spanning multiple batches.
  for (const bits of [4, 12]) {
    const job: Grind = { kind: 'grind', n: 1024, digest: ch.digestBytes(), bits };
    function* search(): Plan<void> {
      if ((yield job) !== true) throw Error('GPU nonce search skipped');
    }
    await gpu.schedule(search());
    if (job.nonce !== grind(ch, bits)) throw Error('out of order proof-of-work nonce');
  }
}

// Keep the lookup columns on the host. The AIR must gather the previous
// circle row from each limb even across a tile boundary.
async function hostTable(gpu: Awaited<ReturnType<typeof createProver>>) {
  const table: Air = {
    logSize: () => 15, maxConstraintLogDegreeBound: () => 16,
    evaluate(row) {
      const value = row.preprocessed('value');
      row.addRelation('table', [value], row.constant(0).sub(row.nextTraceMask()));
    },
  };
  const fixed = Uint32Array.from({ length: 32768 }, (_, i) => i);
  const counts = new Uint32Array(fixed.length);
  counts[7] = 1;
  const config = {
    logBlowup: 1, logLast: 0, powBits: 0, queries: 3,
    preprocessedRoot: traceCommitment([fixed], 1),
    publicLookups: [{ id: 'table', values: [7], multiplicity: P - 1 }],
  };
  const before = gpu.stats.air;
  const result = await gpu.schedule(batchPlan([table], [counts], config, [fixed]), false);
  verifyBatchOrThrow([table], result, config);
  if (gpu.stats.air === before) throw Error('table AIR skipped');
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
    if (required) {
      await transforms(gpu);
      await nonces(gpu);
    }
    if (required && !lowMemory) {
      await hostTable(gpu);
      await residency(gpu);
      const { air, trace, config } = fib('resident', 15, 3, {
        logBlowup: 1, logLast: 0, powBits: 0, queries: 7,
      });
      for (const logBlowup of [1, 2]) {
        const options = { ...config, logBlowup };
        const cpu = prove(air, trace, options);
        const { sampleBatches, air: before } = gpu.stats;
        const actual = await gpu.prove(air, trace, options);
        verifyOrThrow(air, actual, options);
        if (cpu.length !== actual.length || !actual.every((x, i) => x === cpu[i]))
          throw Error('resident proof differs from CPU');
        if (gpu.stats.air <= before || !gpu.stats.quotient || !gpu.stats.fold ||
            !gpu.stats.deviceCopies || !gpu.stats.readByStage[7]) throw Error('resident stages missing');
        if (gpu.stats.sampleBatches - sampleBatches !== 1) throw Error('resident columns sampled separately');
      }
    }
    if (required && (!gpu.stats.trees || !gpu.stats.transforms || gpu.stats.failures))
      throw Error('GPU paths missing');
    return { results, ...gpu.stats };
  } finally { gpu.close(); }
}
Object.assign(globalThis, { suite: { smoke } });
