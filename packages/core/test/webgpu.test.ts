import { compute } from '../src/stark/tiles';
import { rejects } from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { createProver, prove, P, verifyBatch, type Air } from '../index';
import { WideFibonacciEval } from '../src/examples/fibonacci';
import { Domain } from '../src/stark/math';
import { commitTree, extend, run } from '../src/stark/plan';

test('async prover preserves CPU bytes, validates inputs and releases resources', async () => {
  const air = WideFibonacciEval.create(4, 4);
  const trace = Array.from({ length: 4 }, () => new Uint32Array(16));
  const config = { powBits: 0, logLast: 0, logBlowup: 1, queries: 3 };
  const prover = await createProver();
  expect(await prover.prove(air, trace, config)).toEqual(prove(air, trace, config));
  await rejects(prover.prove(air, [], config));
  prover.close();
  await rejects(prover.prove(air, trace, config), /closed/);
  await rejects(createProver({ threshold: -1 }), /threshold/);
});

test('cyclic lookup conserves multiplicity across the row boundary', async () => {
  const air: Air = {
    logSize: () => 4, maxConstraintLogDegreeBound: () => 5,
    evaluate(row) {
      const [here, next] = row.nextMask([0, 1]);
      row.addRelation('ring', [here!], row.constant(1));
      row.addRelation('ring', [next!], row.constant(P - 1));
    },
  };
  const trace = [Uint32Array.from({ length: 16 }, (_, i) => i * i)];
  const config = { powBits: 0, logLast: 0, logBlowup: 2, queries: 3 };
  const prover = await createProver();
  try {
    const batch = await prover.proveBatch([air], trace, config);
    expect(verifyBatch([air], batch, config)).toBeTrue();
    await rejects(prover.prove(air, trace, config), /retain lookup claims/);
  } finally { prover.close(); }
});

test('device lifecycle model preserves CPU results on capacity limits and scoped OOM', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let destroyed = 0, scopes = 0, oom = false;
  const device = {
    limits: { maxStorageBufferBindingSize: 512, maxBufferSize: 512, maxComputeWorkgroupsPerDimension: 64 },
    createShaderModule() {}, async createComputePipelineAsync() { return {}; },
    pushErrorScope() { scopes++; },
    async popErrorScope() { return --scopes && oom ? { message: 'out of memory' } : null; },
    destroy() { destroyed++; },
  };
  const info = { isFallbackAdapter: true };
  const gpu = { async requestAdapter() { return { info, async requestDevice() { return device; } }; } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { gpu } });
  try {
    const fallback = await createProver();
    expect(fallback.backend).toBe('cpu');
    fallback.close();
    info.isFallbackAdapter = false;
    const tree = () => commitTree(3, new Map([[3, () => new Uint32Array(17)]]));
    const expected = run(tree()).root;
    for (const required of [false, true]) {
      const prover = await createProver({ required, lowMemory: true, threshold: 1 });
      expect(prover.backend).toBe('webgpu');
      const wide = () => extend({ columns: [Uint32Array.of(1), Uint32Array.of(2)], to: new Domain(8) });
      oom = false;
      expect(await prover.schedule(wide())).toEqual(run(wide()));
      expect((await prover.schedule(tree())).root).toEqual(expected);
      expect(prover.stats.failures).toBe(0);
      oom = true;
      const pending = prover.schedule(tree());
      expect(() => prover.close()).toThrow('busy');
      if (required) {
        await rejects(pending, /out of memory/);
        await rejects(prover.schedule(tree()), /device lost/);
      } else expect((await pending).root).toEqual(expected);
      expect(prover.stats.failures).toBe(1);
      expect(scopes).toBe(0);
      prover.close();
    }
    expect(destroyed).toBe(2);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('host AIR tiles wrap the previous row across tile boundaries and scatter by limb', async () => {
  const n = 256, block = 128;
  const cols = Array.from({ length: 4 }, (_, h) => Uint32Array.from({ length: n }, (_, i) => h * n + i));
  const out = cols.map(() => new Uint32Array(n));
  let start = 0;
  const ok = await compute({
    kind: 'air', n, block, cols, out, fixed: 0, step: 1, coefficients: [], weights: [],
    shift: [0, 0, 0, 0], inverse: () => 1, previous: i => (i + n - 1) % n,
  }, 4096, false, async (kind, result, input) => {
    expect(kind).toBe(2);
    const previous = input.subarray(-4 * block);
    for (const [h, col] of cols.entries())
      expect(previous.slice(h * block, (h + 1) * block)).toEqual(
        Uint32Array.from({ length: block }, (_, i) => col[(start + i - 1) & (n - 1)]!),
      );
    result.set(previous);
    start += block;
  });
  expect(ok).toBeTrue();
  expect(start).toBe(n);
  for (const [h, col] of cols.entries()) expect([...out[h]!]).toEqual([col[n - 1]!, ...col.slice(0, -1)]);
});
