import { Domain } from '../src/stark/math';
import { enableParallelKernels, disableProverKernels, fastLevel, columnLeaves } from '../src/stark/accelerator';
import { existsSync, readFileSync } from 'node:fs';
import { rejects } from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { createLanes, type serveLane } from '../src/stark/lanes';
import { blake2s } from '../src/vcs/digests';

const wasm = new URL('../../../kernels/target/threads.wasm', import.meta.url);
type Start = Parameters<typeof serveLane>[0];

// Deliver one worker command at each coordinator wait. The real shared WASM
// instance, atomic counters and message handler run under a deterministic clock.
test.skipIf(!existsSync(wasm))(
  'lane model partitions work, retires failed pools and releases each worker once',
  async () => {
    const bytes = readFileSync(wasm);
    const undo: (() => void)[] = [];
    function replace(obj: object, key: string, value: unknown) {
      const original = Object.getOwnPropertyDescriptor(obj, key);
      undo.push(() =>
        original ? Object.defineProperty(obj, key, original) : Reflect.deleteProperty(obj, key),
      );
      Object.defineProperty(obj, key, { value, configurable: true });
    }
    const port = { onmessage: (_event: { data: Start }) => {} };
    let mode = 'ok',
      closed = 0,
      start: Start;
    const suspend = Error('parked');
    try {
      replace(globalThis, 'self', port);
      replace(globalThis, 'postMessage', () => {});
      await import('../src/stark/lane-worker');
      replace(
        globalThis,
        'Worker',
        class {
          onmessage!: () => void;
          onerror!: () => void;
          postMessage(message: Start) {
            start = message;
            if (mode === 'startup') this.onerror();
            else if (mode !== 'silent') this.onmessage();
          }
          terminate() {
            closed++;
          }
        },
      );
      replace(Atomics, 'wait', (c: Int32Array, index: number, previous: number) => {
        if (!index) {
          if (previous) throw suspend;
          return 'not-equal';
        }
        if (mode === 'stall') return 'timed-out';
        expect(c[1]).toBe(1);
        if (mode === 'error') c[2] = -1;
        expect(() => port.onmessage({ data: start })).toThrow(suspend);
        expect(c[1]).toBe(0);
        return 'ok';
      });
      for (const count of [1, 3, 16]) await rejects(createLanes(bytes, 'worker', count), /expected/);
      // A half-length input crosses the split between shared and local stages.
      const domain = new Domain(16);
      const input = Uint32Array.from({ length: 32768 }, (_, i) => i * 19 + 7);
      const expected = domain.transform(input, false);
      await enableParallelKernels(bytes, 'worker', 2);
      try {
        const actual = domain.transform(input, false);
        expect(actual).toEqual(expected);
        const padded = new Uint32Array(65536);
        padded.set(input);
        expect(domain.transform(actual, true)).toEqual(padded);
        // Distinct affine columns expose swapped lane, row and block offsets.
        for (const width of [16, 18, 26, 32]) {
          const cols = Array.from({ length: width }, (_, j) =>
            Uint32Array.from({ length: 16384 }, (_, i) => i + j * 16384));
          const leaves = width === 16 || width === 32
            ? columnLeaves(16384, cols)!
            : fastLevel(16384, width, undefined, i => cols.map(c => c[i]!))!;
          for (const i of [0, 8191, 8192, 16383]) {
            const row = Uint32Array.from(cols.map(col => col[i]!));
            expect(leaves.slice(i * 32, (i + 1) * 32)).toEqual(blake2s(new Uint8Array(row.buffer)));
          }
        }
        const child = Uint8Array.from({length: 32}, (_, j) => 7 * j);
        const packed = Uint32Array.from({ length: 65536 }, (_, i) => i * 31);
        const parents = columnLeaves(16384, [packed], child)!;
        for (const i of [0, 8191, 8192, 16383]) {
          const limbs = new Uint8Array(packed.buffer, i * 16, 16);
          expect(parents.slice(i * 32, (i + 1) * 32)).toEqual(blake2s(Uint8Array.of(...child, ...child, ...limbs)));
        }
        const hashes = fastLevel(16384, 1, undefined, i => [input[i]!])!;
        for (const i of [0, 8191, 8192, 16383])
          expect(hashes.slice(32 * i, 32 * i + 32)).toEqual(blake2s(new Uint8Array(input.slice(i, i + 1).buffer)));
      } finally { disableProverKernels(); }
      for (const outcome of ['ok', 'error', 'stall']) {
        mode = outcome;
        const pool = await createLanes(bytes, 'worker', 2);
        const send = (n: number) => pool.dispatch('hash1', n, 65536, 65792, 1);
        for (const n of [0, -8, 4, 7, NaN]) expect(() => send(n)).toThrow('invalid');
        expect(() => pool.dispatch('hash1', 8, ...Array<number>(26).fill(0))).toThrow('invalid');
        if (mode === 'ok') {
          pool.dispatch('grindRange', 8, 65536, 0, 0, 0);
          expect([...new Uint32Array(start!.memory.buffer, 65568, 2)]).toEqual([0, 4]);
          const words = new Uint32Array(start!.memory.buffer, 65536, 16);
          const output = new Uint8Array(start!.memory.buffer, 65792, 512);
          for (const n of [8, 16, 8]) {
            for (let i = 0; i < n; i++) words[i] = i + n;
            send(n);
            for (let i = 0; i < n; i++)
              expect(output.slice(i * 32, i * 32 + 32)).toEqual(
                blake2s(new Uint8Array(words.slice(i, i + 1).buffer)),
              );
          }
        } else {
          expect(() => send(8)).toThrow(mode === 'stall' ? 'timeout' : 'failed');
          expect(() => send(8)).toThrow('invalid');
        }
        pool.close();
        pool.close();
        expect(() => send(8)).toThrow('invalid');
      }
      mode = 'startup';
      await rejects(createLanes(bytes, 'worker', 2), /startup failed/);
      mode = 'silent';
      replace(globalThis, 'setTimeout', (callback: () => void) => queueMicrotask(callback));
      await rejects(createLanes(bytes, 'worker', 2), /startup timeout/);
      expect(closed).toBe(6);
    } finally {
      for (const restore of undo.reverse()) restore();
    }
  },
);
