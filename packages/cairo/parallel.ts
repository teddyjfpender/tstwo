import { Worker, parentPort, workerData } from 'node:worker_threads';
import { Domain } from '../core/src/stark/math';
import { enableProverKernels } from '../core/src/stark/accelerator';
import { hashLevel } from '../core/src/stark/hash';
import { Tree } from '../core/src/stark/merkle';
import { publicColumns, reader, type Preprocessing } from './public';

type Task =
  | { op: 'fft'; indices: number[] }
  | { op: 'hash'; from: number; n: number; out: Uint8Array; children?: Uint8Array; cols: Uint32Array[] };
const columns = publicColumns();
type Result = [number, Uint32Array, Uint32Array][];
function run(task: Task): Result {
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
