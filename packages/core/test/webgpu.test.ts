import {
  compute, fftTileLog, grindBatches, Kernel, readbackBatches, residentCopies, sampleResident,
  transformPasses, type Copy, type Pass,
} from '../src/stark/tiles';
import { rejects } from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { createProver, prove, P, verifyBatch, type Air } from '../index';
import { WideFibonacciEval } from '../src/examples/fibonacci';
import { Domain, inv, type Q } from '../src/stark/math';
import { positions } from '../src/stark/layout';
import { pairs, Tree } from '../src/stark/merkle';
import { commitTree, extend, run, type Grind, type SampleColumn } from '../src/stark/plan';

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
  const info = { isFallbackAdapter: true, description: '' };
  const gpu = { async requestAdapter() { return { info, async requestDevice() { return device; } }; } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { gpu } });
  try {
    const fallback = await createProver();
    expect(fallback.backend).toBe('cpu');
    fallback.close();
    info.isFallbackAdapter = false;
    info.description = 'SwiftShader Device';
    const software = await createProver();
    expect(software.backend).toBe('cpu');
    software.close();
    info.description = '';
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

test('resident samples share one basis and split columns at binding and workgroup limits', async () => {
  const low: Q[] = [[0, 1, 2, 3], [1, 2, 3, 4], [2, 3, 4, 5], [3, 4, 5, 6]];
  for (const [limit, maxGroups] of [[28, 64], [1024, 3]] as const) {
    const columns: SampleColumn[] = [8, 20, 4].map((length, k) => ({
      poly: Uint32Array.from({ length }, (_, i) => 100 * k + i),
    }));
    const batches: number[] = [];
    await sampleResident(low, columns, limit, maxGroups, async (kind, result, basis, passes, count, _, copies) => {
      const blocks = result.length / 4;
      batches.push(blocks);
      expect(kind).toBe(7);
      expect(count).toBe(1);
      expect(passes).toEqual([[blocks * 128, low.length, 0, 0]]);
      expect([...basis]).toEqual(low.flat());
      let at = 0;
      for (const [poly, start, offset, length] of copies!) {
        expect(offset).toBe(basis.length + at);
        result.set(poly.subarray(start, start + length), at);
        at += length;
      }
      expect(at).toBe(result.length);
    });
    expect(batches).toEqual([3, 3, 2]);
    for (const { poly, blocks } of columns) expect(blocks).toEqual(poly);
  }
  const invalid = [{ poly: Uint32Array.of(1) }];
  await rejects(sampleResident(low, invalid, 19, 4, async () => {}), /insufficient/);
  await rejects(sampleResident(low, invalid, 20, 4, async () => {}), /incomplete/);
});

test('proof-of-work batches advance the high word and retain the first hit', async () => {
  const n = 2 ** 31;
  const job: Grind = { kind: 'grind', n, bits: 32, digest: new Uint8Array(32).fill(1) };
  const ranges: number[][] = [];
  await grindBatches(job, async (_, hit, digest, [params]) => {
    expect([...digest]).toEqual(Array(8).fill(0x01010101));
    ranges.push(params!);
    if (ranges.length === 3) hit[0] = n - 17;
  });
  expect(ranges).toEqual([[n, 0, 0, 0xffffffff], [n, 0, n, 0xffffffff], [n, 1, 0, 0xffffffff]]);
  expect(job.nonce).toBe(2n ** 32n + 17n);
  await rejects(grindBatches(job, async () => {}, 1), /nonce exhausted/);
});

test('unshifted constraints pack weights once and respect per-coset reciprocals', async () => {
  const n = 256, block = n / 2, cols = [new Uint32Array(n).fill(9)];
  const bytecode = Uint32Array.of(0, 0, 0, 1, 9, 0, 3, 0, 1);
  const weights: Q[] = [[1, 2, 3, 4]], out = weights[0]!.map(() => new Uint32Array(n));
  const job = { kind: 'air' as const, n, block, cols, out, bytecode, weights, constraints: [2],
    inverse: (i: number) => i + 1 };
  let count = 0;
  expect(await compute(job, 4096, false, async (_, result, input, [pass]) => {
    expect([...input.subarray(0, 15)]).toEqual([1 + block * count, ...bytecode, 2, ...weights[0]!]);
    expect(input.subarray(15)).toEqual(cols[0]!.subarray(0, block));
    expect(pass!.slice(0, 3)).toEqual([block, 10, 15]);
    result.fill(++count);
  })).toBeTrue();
  expect(count).toBe(2);
  expect(out.every(col => col[0] === 1 && col.at(-1) === 2)).toBeTrue();
  const wide = { ...job, bytecode: new Uint32Array(3 * 65) };
  expect(await compute(wide, 4096, false, async () => {})).toBeFalse();
});

test('local FFTs keep normalization and coefficient expansion in the outer passes', () => {
  const from = new Domain(fftTileLog + 1), to = new Domain(fftTileLog + 3);
  const passes: Pass[] = [];
  const twiddles = new Uint32Array(from.size + to.size);
  const forward = transformPasses(passes, twiddles, 1, from, true);
  const end = transformPasses(passes, twiddles, forward, to, false, from);
  expect(passes).toEqual([
    [from.size, 0, 1, 1, Kernel.LocalTransform],
    [from.size, from.size / 2, from.size - 1, inv(from.size), Kernel.Transform],
    [to.size, from.size / 2, forward, 0xffffffff, Kernel.Transform],
    [to.size, 0, forward + to.size / from.size, 0, Kernel.LocalTransform],
  ]);
  let at = 1;
  for (const table of [...from.backward, ...to.forward.slice(0, from.log).reverse()]) {
    expect([...twiddles.subarray(at, at + table.length)]).toEqual([...table]);
    at += table.length;
  }
  expect(at).toBe(end);
});

test('readback respects maxBufferSize for CPU fallback and aligned FRI openings', () => {
  const a = new Uint32Array(256), b = a.slice(), c = a.slice();
  const host = new Uint32Array(1024);
  const saved = new Map([[a, { stride: 1 }], [b, { stride: 1 }], [c, { stride: 1 }]]);
  const cols: Uint32Array[] = [host, a, a, b, c];
  const batches = [...readbackBatches(cols, saved, 2048)];
  expect(batches.map(batch => batch.bytes)).toEqual([2048, 1024]);
  expect(batches.flatMap(batch => batch.parts.map(([v]) => cols.indexOf(v)))).toEqual([1, 3, 4]);
  expect(() => [...readbackBatches(cols, saved, 512)]).toThrow('device limit');

  const packed = new Uint32Array(1024);
  saved.set(packed, { stride: 4 });
  const open = { max: 9, qs: [0, 42, 254, 256, 511] };
  const blocks = [...readbackBatches([a, packed], saved, 4096, open)];
  expect(blocks.map(batch => batch.bytes)).toEqual([3072, 2048]);
  expect(blocks.flatMap(batch => batch.parts.map(([, i, n]) => [i, n])))
    .toEqual([[0, 64], [64, 64], [128, 64], [192, 64], [0, 512], [512, 512]]);
  const sparse = [...readbackBatches([a, packed], saved, 4096, { max: 9, qs: [128, 129] })];
  expect(sparse.flatMap(batch => batch.parts.map(([, i, n]) => [i, n])))
    .toEqual([[64, 64], [0, 512]]);
  expect([...readbackBatches([host], saved, 4096)]).toEqual([]);
});

test('readback alone reconstructs every discarded level of a mixed-height opening', () => {
  const log = 10, keep = log - 6;
  const sizes = [10, 9, 8, 7, 6, 5, 4];
  const open = { max: 11, qs: [128, 129, 1023, 2047] };
  for (const stride of [1, 4]) {
    const rows = (cols: Uint32Array[]) => new Map(cols.map((v, j) =>
      [sizes[j]!, (i: number) => v.subarray(i * stride, (i + 1) * stride)]));
    const sources = sizes.map(l => Uint32Array.from({ length: stride * 2 ** l }, (_, i) => l + i));
    const full = new Tree(log, rows(sources));
    const partial = sources.map(v => new Uint32Array(v.length));
    const saved = new Map<Uint32Array, { stride: number; source: Uint32Array }>();
    partial.forEach((v, j) => saved.set(v, { stride, source: sources[j]! }));
    for (const { parts } of readbackBatches(partial, saved, 4096, open)) {
      for (const [v, start, n] of parts) v.set(saved.get(v)!.source.subarray(start, start + n), start);
    }
    const pos = positions({ max: open.max, sizes }, open.qs);
    if (stride === 4) for (const [l, indices] of pos) pos.set(l, pairs(indices));
    const rebuilt = Tree.fromFrontier(log, keep, rows(partial), full.levels[keep]!);
    expect(rebuilt.open(pos)).toEqual(full.open(pos));
  }
});

test('retaining a tile requires space for each full destination', () => {
  const a = new Uint32Array(256), b = new Uint32Array(1024);
  const copies: Copy[] = [[a, 0, 0, 128], [b, 512, 128, 128]];
  expect(residentCopies(copies, 4096)).toBe(copies);
  expect(residentCopies(copies, 2048)).toEqual([]);
});
