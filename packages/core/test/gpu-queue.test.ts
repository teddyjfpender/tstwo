import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { deviceQueue } from '../src/stark/gpu-queue';
import { createDomainCache, provingDomain } from '../src/stark/domains';
import type { Arithmetic, Grind } from '../src/stark/plan';
import { Domain, inv, zero } from '../src/stark/math';
import {
  compute, fftTileLog, grindBatches, Kernel, residentRows, ScanPhase, transformPasses, transformWork,
  type Copy, type Pass,
} from '../src/stark/tiles';

test('the SIMD crossover applies only to short nonresident transforms', () => {
  expect(transformWork(1024, 128, false)).toBe(131072);
  expect(transformWork(1024, 128, true)).toBe(8192);
  expect(transformWork(4096, 256, true)).toBe(65536);
  expect(transformWork(residentRows, 3, true)).toBe(3 * residentRows);
  expect(transformWork(2, 1, true)).toBe(1);
});

test('radix-four passes pair global strides without crossing local or domain boundaries', () => {
  const from = new Domain(fftTileLog + 2), to = new Domain(fftTileLog + 3);
  const words = new Uint32Array(from.size + to.size), passes: Pass[] = [];
  const offset = transformPasses(passes, words, 1, from, true);
  const end = transformPasses(passes, words, offset, to, false, from);
  expect(passes).toEqual([
    [from.size, 0, 1, 1, Kernel.LocalTransform],
    [from.size, from.size / 4, from.size - 3, inv(from.size), Kernel.Radix4],
    [to.size, from.size / 4, offset, 0xffffffff, Kernel.Radix4],
    [to.size, 0, offset + 6, 0, Kernel.LocalTransform],
  ]);
  const expected = [...from.backward, ...to.forward.slice(0, from.log).reverse()];
  expect([...words.subarray(1, end)]).toEqual(expected.flatMap(t => [...t]));
});

test('combined proof-of-work batches use the dispatched width for nonce decoding', async () => {
  const job: Grind = { kind: 'grind', n: 2 ** 20, bits: 24, digest: new Uint8Array(32) };
  const width = 4 * job.n, offsets: number[] = [];
  await grindBatches(job, async (_, hit, __, [pass]) => {
    expect(pass![0]).toBe(width);
    offsets.push(pass![2]);
    if (offsets.length === 2) hit[0] = width - 7;
  }, 1, width);
  expect(offsets).toEqual([0, width]);
  expect(job.nonce).toBe(BigInt(width + 7));
});

test('fully resident AIR leaves only its header in host memory', async () => {
  const n = 256, cols = [new Uint32Array(n)];
  const out = zero.map(() => new Uint32Array(n));
  const bytecode = Uint32Array.of(0, 0, 0);
  const weights = [zero];
  await compute({ kind: 'air', n, block: n, cols, out, bytecode, weights,
    constraints: [0], inverse: () => 1 }, 8192, false, async (_, __, input, ___, _count, _arena, copies) => {
    expect([...input]).toEqual([1, ...bytecode, 0, ...zero]);
    expect(copies).toEqual([[cols[0]!, 0, input.length, n]]);
  }, v => v === cols[0]);
});

test('sparse scans keep all four limbs together in occupied-row order', async () => {
  const n = 1024, rows = [1023, 0, 279];
  const cols = [1, 2, 3, 4].map(k => {
    const v = new Uint32Array(n);
    for (const row of rows) v[row] = row + k;
    return v;
  });
  const out: Uint32Array[] = [];
  await compute({ kind: 'scan', n, shift: zero, cols, rows, out }, 8192, false,
    async (kind, _, data, passes) => {
      expect(kind).toBe(Kernel.Scan);
      expect([...data]).toEqual([...zero, ...rows.flatMap(i => [i, ...cols.map(v => v[i]!)])]);
      expect(passes).toEqual([
        [rows.length, n, 0, ScanPhase.Scatter],
        [8, n, 10, ScanPhase.Sparse],
        [1, n, 10, ScanPhase.Prefix],
        [n, n, 10, ScanPhase.Apply],
      ]);
    });
  expect(out.map(v => v.length)).toEqual([n, n, n, n]);
});

test('resident quotient flags and folded frontiers use disjoint slots in one readback', async () => {
  const n = 1024, x = new Uint32Array(n), out = new Uint32Array(4 * n);
  const frontier = new Uint8Array(n / 2);
  const jobs: Arithmetic[] = [
    { kind: 'quotient', n, xTwiddles: x, yTwiddles: x, cols: [x], groups: [], out },
    { kind: 'fold', n, x, y: x, line: new Uint32Array(8 * n), circle: new Uint32Array(),
      alpha: zero, alpha2: zero, hasCircle: false, out, frontier },
  ];
  for (const job of jobs) {
    const offsets: number[] = [], targets = new Set<Uint32Array>();
    await compute(job, 5120, false, async (...args) => {
      const [, , , passes, , , , , options] = args;
      expect(passes[0]![0]).toBe(256);
      const { offset, target } = options!.batch!;
      targets.add(target);
      offsets.push(offset);
      target[offset] = offsets.length;
    }, v => v === out);
    expect(targets.size).toBe(1);
    expect(offsets).toEqual(job.kind === 'quotient' ? [0, 1, 2, 3] : [0, 32, 64, 96]);
  }
  expect([0, 128, 256, 384].map(i => frontier[i])).toEqual([1, 2, 3, 4]);
});

type DeviceState = { live: Set<object>; writes: number; scopes: number; destroyed: number; maps: number };
async function withDevice(check: (state: DeviceState) => Promise<void>) {
  const state: DeviceState = { live: new Set(), writes: 0, scopes: 0, destroyed: 0, maps: 0 };
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 20, maxBufferSize: 1 << 20,
      minUniformBufferOffsetAlignment: 256, maxComputeWorkgroupsPerDimension: 65535 },
    queue: { submit() {}, writeBuffer() { state.writes++; } },
    createShaderModule() {},
    async createComputePipelineAsync() { return { getBindGroupLayout() {} }; },
    createBindGroup() {},
    createBuffer({ size }: { size: number }) {
      const buffer = {
        size,
        async mapAsync() { if (++state.maps > 1) throw Error('map failed'); },
        getMappedRange() { return Uint32Array.of(1, 0).buffer; },
        unmap() {},
        destroy() { state.live.delete(buffer); },
      };
      state.live.add(buffer);
      return buffer;
    },
    createCommandEncoder() {
      return {
        clearBuffer() {},
        copyBufferToBuffer(source: object) {
          if (!state.live.has(source)) throw Error('copy from a released buffer');
        },
        finish() {},
        beginComputePass() {
          return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
        },
      };
    },
    pushErrorScope() { state.scopes++; },
    async popErrorScope() { state.scopes--; return null; },
    destroy() { state.destroyed++; },
  };
  const globals = {
    navigator: { gpu: { async requestAdapter() { return { async requestDevice() { return { ...device }; } }; } } },
    GPUBufferUsage: { STORAGE: 1, COPY_SRC: 2, COPY_DST: 4, UNIFORM: 8, MAP_READ: 16 },
    GPUMapMode: { READ: 1 },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value });
  try {
    await check(state);
  } finally {
    for (const name of Object.keys(globals)) {
      const previous = original[name];
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

test('growing a tower retires obsolete twiddles independently on each queue', async () => {
  await withDevice(async state => {
    const fixed = new Uint32Array(4096);
    const domains = createDomainCache();
    const first = await deviceQueue(true, new WeakSet([fixed]), domains);
    const second = await deviceQueue(true, undefined, domains);
    first.retain = second.retain = true;
    const domain = domains.provingDomain(14), old = domain.forward[0]!;
    const pending: Copy[] = [];
    const pack = first.cache(domain, pending)!;
    expect(pack(old, 0)).toBeTrue();
    expect(second.cache(domain, [])!(old, 0)).toBeTrue();
    expect(first.resident(fixed)).toBeTrue();

    // A different session grows the shared tower while the first one
    // is still assembling a dispatch. Its pending upload must survive.
    const replacement = domains.provingDomain(14, 15);
    expect(replacement).not.toBe(domain);
    expect(pack(old, old.length)).toBeFalse();
    expect(first.cache(replacement, pending)).toBeUndefined();
    expect(first.resident(old)).toBeTrue();
    expect(state.live.size).toBe(3);
    const result = new Uint32Array(domain.size);
    await first.dispatch(Kernel.Transform, result, new Uint32Array(domain.size),
      [[domain.size, 1, 0, 0]], 1, undefined, [], [[result, 0, 0, result.length]], { twiddles: pending });
    first.drop(result);

    const live = state.live.size, writes = state.writes;
    const next = first.cache(replacement, [])!;
    expect(first.stats.twiddleBytes).toBe(0);
    expect(first.resident(old)).toBeFalse();
    expect(second.resident(old)).toBeTrue();
    expect(state.live.size).toBe(live - 1);
    const fresh = replacement.forward[1]!;
    expect(next(fresh, 0)).toBeTrue();
    expect(first.stats.twiddleBytes).toBe(fresh.byteLength);
    expect(first.stats.publicTableBytes).toBe(fixed.byteLength);
    expect(first.resident(fixed)).toBeTrue();
    expect(state.writes).toBe(writes + 1);
    await Promise.all([first.flush(), second.flush()]);
    first.close();
    second.close();
    expect(state.live.size).toBe(0);
    expect(state.scopes).toBe(0);
  });
});

test('the device cache admits only reusable data and releases it after a failed map', async () => {
  await withDevice(async state => {
    const fixed = new Uint32Array(4096), oversized = new Uint32Array(1 << 19);
    const queue = await deviceQueue(true, new WeakSet([fixed, oversized]));
    const domain = provingDomain(14), copies: Copy[] = [];
    expect(queue.cache(domain, copies)).toBeUndefined();
    expect(queue.resident(fixed)).toBeFalse();
    queue.retain = true;
    expect(queue.cache(new Domain(14), copies)).toBeUndefined();
    const cache = queue.cache(domain, copies)!;
    expect(cache(domain.forward[0]!, 1)).toBeTrue();
    expect(cache(domain.forward[0]!, 16)).toBeTrue();
    expect(copies.map(c => c[2])).toEqual([1, 16]);
    expect(cache(domain.forward.at(-1)!, 0)).toBeFalse();
    expect(queue.resident(fixed)).toBeTrue();
    expect(queue.resident(fixed)).toBeTrue();
    expect(queue.resident(fixed.slice())).toBeFalse();
    expect(queue.resident(oversized)).toBeFalse();
    expect(state.writes).toBe(2);
    expect(queue.stats.twiddleBytes).toBe(4 * 8192);
    expect(queue.stats.publicTableBytes).toBe(fixed.byteLength);
    expect(state.scopes).toBe(2);
    // The first tile reports a zero denominator and the last succeeds.
    // One map at the end must still reject the earlier tile's failure.
    const target = new Uint32Array(2), words = new Uint32Array(8), out = new Uint32Array(16);
    const tile = (offset: number) => queue.dispatch(Kernel.Quotient, words, words,
      [[2, 0, 0, 0]], 1, 36, [], [[out, offset * 8, 0, 8]], { batch: { target, offset } });
    await tile(0);
    expect(state.maps).toBe(0);
    await rejects(tile(1), /zero denominator/);
    expect(state.maps).toBe(1);
    queue.drop(out);
    await rejects(queue.dispatch(Kernel.Tree, words, words, [[1, 0, 0, 0]], 1, 64), /map failed/);
    expect(state.scopes).toBe(0);
    expect(queue.stats.failures).toBe(1);
    expect(state.live.size).toBe(0);
    expect(queue.device).toBeUndefined();
    queue.close();
    expect(state.destroyed).toBe(1);
  });
});
