import { writeFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { fillPedersen } from './pedersen';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { Domain } from '../core/src/stark/math';
import { hashPacked, setHashBatch, enableProverKernels } from '../core/src/stark/accelerator';
import { hashLevel } from '../core/src/stark/hash';
import { Tree } from '../core/src/stark/merkle';
import { publicColumns, reader, type Preprocessing } from './public';

type Task =
  | { op: 'fft'; indices: number[] }
  | { op: 'fill'; dir: string; lane: number; lanes: number }
  | { op: 'extend'; dir: string; lane: number; lanes: number }
  | {
      op: 'hash';
      from: number;
      n: number;
      out: Uint8Array;
      children?: Uint8Array;
      cols: Uint32Array[];
    };
const columns = publicColumns();
type Result = [number, Uint32Array, Uint32Array][];
// Each worker writes disjoint windows. After a barrier it transforms
// whole columns, so no array needs to cross a worker boundary.
function mappedPoints(dir: string, name: string) {
  const bytes = Bun.mmap(join(dir, name), { shared: true });
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
}
function run(task: Task): Result {
  if (task.op === 'fill') {
    const raw = Array.from({ length: 56 }, (_, i) => mappedPoints(task.dir, 'b' + i));
    fillPedersen(raw, task.lane, task.lanes, () => Bun.gc(true));
    return [];
  }
  if (task.op === 'extend') {
    const d = new Domain(23),
      e = new Domain(24);
    for (let j = task.lane; j < 56; j += task.lanes) {
      const a = d.transform(mappedPoints(task.dir, 'b' + j), true);
      const i = pointIndex(j);
      writeFileSync(join(task.dir, 'p' + i), a, { flag: 'wx' });
      writeFileSync(join(task.dir, 'x' + i), e.transform(a, false), { flag: 'wx' });
      Bun.gc(true);
    }
    return [];
  }
  if (task.op === 'hash') {
    const { n, from, children, out, cols } = task;
    const read = reader(cols);
    out.set(
      hashLevel(
        n,
        children?.subarray(64 * from, 64 * (from + n)),
        cols.length ? (i) => read(i + from) : undefined,
      ),
      32 * from,
    );
    return [];
  }
  const share = (v: Uint32Array) => {
    const a = new Uint32Array(new SharedArrayBuffer(v.byteLength));
    a.set(v);
    return a;
  };
  let d: Domain | undefined, e: Domain | undefined;
  return task.indices.map((i) => {
    const { log, value } = columns[i]!;
    if (!d || d.log !== log) {
      e = d?.log === log + 1 ? d : new Domain(log + 1);
      d = new Domain(log);
    }
    const v = new Uint32Array(2 ** log);
    for (let j = 0; j < v.length; j++) v[j] = value(j);
    const p = d.transform(v, true);
    return [i, p, share(e!.transform(p, false))];
  });
}

if (parentPort && workerData?.cairoPublic) {
  enableProverKernels(workerData.cairoPublic);
  parentPort.on('message', (task: Task) => {
    const result = run(task);
    parentPort!.postMessage(
      result,
      result.map(([, p]) => p.buffer as ArrayBuffer),
    );
  });
}

function dispatch(w: Worker, task: Task) {
  return new Promise<Result>((resolve, reject) => {
    const done = (v: Result) => {
      w.off('error', fail);
      resolve(v);
    };
    const fail = (err: Error) => {
      w.off('message', done);
      reject(err);
    };
    w.once('message', done);
    w.once('error', fail);
    w.postMessage(task);
  });
}
// Worker entry point and coordinator are bundled together by the Node CLI.
export async function parallelPreprocess(wasm: Uint8Array, count: number): Promise<Preprocessing> {
  const workers = Array.from(
    { length: count },
    () => new Worker(new URL(import.meta.url), { workerData: { cairoPublic: wasm } }),
  );
  const polys: Uint32Array[] = [],
    ext: Uint32Array[] = [];
  try {
    const jobs: number[][] = [];
    for (const [i, col] of columns.entries()) {
      const last = jobs.at(-1);
      if (!last || col.log >= 19 || columns[last[0]!]!.log !== col.log) jobs.push([i]);
      else last.push(i);
    }
    await Promise.all(
      workers.map(async (worker) => {
        while (jobs.length) {
          const indices = jobs.shift()!;
          for (const [i, p, x] of await dispatch(worker, { op: 'fft', indices })) {
            polys[i] = p;
            ext[i] = x;
          }
        }
      }),
    );
    const levels: Uint8Array[] = [];
    for (let l = 25; l >= 0; l--) {
      const n = 2 ** l,
        children = levels[l + 1],
        cols = ext.filter((_, i) => columns[i]!.log + 1 === l);
      if (l <= 16) {
        levels[l] = hashLevel(n, children, cols.length ? reader(cols) : undefined);
        continue;
      }
      const out = new Uint8Array(new SharedArrayBuffer(n * 32));
      const block = Math.ceil(n / (4 * count)) * 4;
      await Promise.all(
        workers.map((worker, i) => {
          const from = i * block;
          return dispatch(worker, {
            op: 'hash',
            n: Math.min(block, n - from),
            from,
            out,
            cols,
            children,
          });
        }),
      );
      levels[l] = out;
    }
    return { polys, ext, tree: Tree.fromLevels(levels), pedersen: false, points: [] };
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}

// Stream large levels through fixed shared buffers. The coordinator can fill
// the next slot while workers hash the previous ones, even with mapped trees.
const rowsPerTask = 65536;
const makeSlot = () => ({
  state: new Int32Array(new SharedArrayBuffer(4)),
  input: new Uint8Array(new SharedArrayBuffer(rowsPerTask * 20 * 4)),
  output: new Uint8Array(new SharedArrayBuffer(rowsPerTask * 32)),
});
if (parentPort && workerData?.cairoHash) {
  const { state, input, output } = workerData.slot as ReturnType<typeof makeSlot>;
  enableProverKernels(workerData.cairoHash);
  parentPort.on('message', ([size, width]: number[]) => {
    try {
      hashPacked(size!, width!, input, output);
      Atomics.store(state, 0, 0);
    } catch {
      Atomics.store(state, 0, -1);
    }
    Atomics.notify(state, 0);
  });
}

export async function parallelHashing(wasm: Uint8Array, count: number) {
  const pool = Array.from({ length: count - 1 }, () => {
    const slot = makeSlot();
    const worker = new Worker(new URL(import.meta.url), { workerData: { cairoHash: wasm, slot } });
    return { ...slot, worker, start: 0, length: 0 };
  });
  const stop = async () => {
    setHashBatch();
    await Promise.all(pool.map((v) => v.worker.terminate()));
  };
  if (!pool.length) return stop;
  setHashBatch((n, width, pack) => {
    const out = new Uint8Array(n * 32);
    const collect = (slot: (typeof pool)[number]) => {
      if (!slot.length) return;
      // Bound waiting if the worker exits before publishing a result.
      if (
        Atomics.wait(slot.state, 0, 1, 30000) === 'timed-out' ||
        Atomics.load(slot.state, 0) !== 0
      )
        throw Error('Cairo Merkle worker failed');
      out.set(slot.output.subarray(0, slot.length * 32), slot.start * 32);
      slot.length = 0;
    };
    // Wide public levels include up to 73 words per row. Keep them
    // in the same fixed-size slots as the narrower proof levels.
    const batch = width <= 20 ? rowsPerTask : rowsPerTask / 4;
    for (let i = 0; i < n; i += batch) {
      const slot = pool[(i / batch) % pool.length]!;
      collect(slot);
      slot.start = i;
      slot.length = Math.min(n - i, batch);
      pack(i, slot.length, slot.input);
      Atomics.store(slot.state, 0, 1);
      slot.worker.postMessage([slot.length, width]);
    }
    pool.forEach(collect);
    return out;
  });
  return stop;
}

function pointIndex(j: number) {
  return publicColumns(true, []).findIndex((c) => c.name === 'pedersen_points_' + j);
}
export async function prepareMappedPoints(dir: string, wasm: Uint8Array, count: number) {
  // Bound concurrent domain tables and kernel memory on this low-memory path.
  const lanes = Math.min(count, 4);
  for (let j = 0; j < 56; j++) {
    const path = join(dir, 'b' + j);
    writeFileSync(path, '', { flag: 'wx' });
    truncateSync(path, 4 * 2 ** 23);
  }
  const workers = Array.from(
    { length: lanes },
    () => new Worker(new URL(import.meta.url), { workerData: { cairoPublic: wasm } }),
  );
  try {
    for (const op of ['fill', 'extend'] as const)
      await Promise.all(workers.map((w, lane) => dispatch(w, { op, dir, lane, lanes })));
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
  const load = (prefix: string) =>
    Array.from({ length: 56 }, (_, j) =>
      mappedPoints(dir, prefix + (prefix === 'b' ? j : pointIndex(j))),
    );
  return { raw: load('b'), polys: load('p'), ext: load('x') };
}
