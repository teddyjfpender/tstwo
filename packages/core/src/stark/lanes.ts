import { hashOps } from './kernel-ops';

// One coordinator in a dedicated Worker. Its synchronous plan owns the shared
// arena until all lanes report completion. Arguments are byte offsets or u32s.
const ops = [
  'grindRange',
  'transformRange',
  'tableRange',
  'quotientRange',
  'foldRange',
  ...hashOps,
  'hashCols16',
  'hashCols32',
  'hashPrefix',
  'hashRows',
  'airRange',
  'mergeRange',
  'treeRange',
  'domainRange',
  'inverseRange',
  'sampleRange',
  'packedQuotientRange',
  'scanRange',
] as const;
type Op = (typeof ops)[number];
type Functions = Record<Op, (...args: number[]) => number>;
type Start = {
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
  control: Int32Array;
  id: number;
};
function runLane(f: Functions, c: Int32Array, id: number) {
  const op = ops[c[2]!]!,
    lanes = c[3]!,
    n = c[4]!;
  const start = (n * id) / lanes,
    end = start + n / lanes;
  const a = c.subarray(6, 6 + c[5]!);
  if (op.startsWith('hash')) {
    f[op](a[0]! + start * a[2]! * 4, a[1]! + start * 32, end - start, op === 'hashRows' ? a[2]! : a[3] ?? 0);
  } else if (!f[op](start, end, ...a)) throw Error('invalid kernel result');
}

// Build this function as a separate worker entry point. No dynamic evaluation.
export function serveLane({ module, memory, control: c, id }: Start) {
  const f = new WebAssembly.Instance(module, { env: { memory } }).exports as unknown as Functions;
  let seen = 0;
  postMessage(true);
  for (;;) {
    Atomics.wait(c, 0, seen);
    seen = Atomics.load(c, 0);
    if (id >= c[3]!) continue;
    try {
      runLane(f, c, id);
    } catch {
      Atomics.store(c, 31, 1);
    }
    if (Atomics.sub(c, 1, 1) === 1) Atomics.notify(c, 1);
  }
}

export async function createLanes(bytes: Uint8Array, workerURL: string, count: number) {
  if (!Number.isInteger(count) || count < 2 || count > 8 || count & (count - 1))
    throw Error('expected 2, 4 or 8 lanes');
  const module = await WebAssembly.compile(Uint8Array.from(bytes));
  const memory = new WebAssembly.Memory({ initial: 4097, maximum: 8192, shared: true });
  const exports = new WebAssembly.Instance(module, { env: { memory } }).exports;
  // A standalone module silently ignores env.memory. Its workers would
  // acknowledge jobs after writing to unrelated, private memory.
  if (exports.memory !== memory) throw Error('parallel kernels require shared threads.wasm');
  const c = new Int32Array(new SharedArrayBuffer(128));
  const workers: Worker[] = [];
  let state: 'idle' | 'busy' | 'closed' = 'idle';
  function close() {
    state = 'closed';
    for (const w of workers.splice(0)) w.terminate();
  }
  try {
    await Promise.all(
      Array.from(
        { length: count - 1 },
        (_, index) =>
          new Promise<void>((resolve, reject) => {
            const w = new Worker(workerURL);
            workers.push(w);
            const timeout = setTimeout(() => reject(Error('lane startup timeout')), 10000);
            w.onmessage = () => {
              clearTimeout(timeout);
              resolve();
            };
            w.onerror = () => {
              clearTimeout(timeout);
              reject(Error('lane startup failed'));
            };
            w.postMessage({ module, memory, control: c, id: index + 1 });
          }),
      ),
    );
  } catch (e) {
    close();
    throw e;
  }
  function dispatch(op: Op, n: number, ...args: number[]) {
    if (
      state !== 'idle' ||
      !Number.isSafeInteger(n) ||
      n <= 0 ||
      n % (4 * count) ||
      args.length > 25 ||
      typeof exports[op] !== 'function'
    )
      throw Error('invalid lane job');
    c.set([ops.indexOf(op), count, n, args.length, ...args], 2);
    Atomics.store(c, 1, count - 1);
    Atomics.add(c, 0, 1);
    Atomics.notify(c, 0);
    state = 'busy';
    runLane(exports as unknown as Functions, c, 0);
    for (let left = Atomics.load(c, 1); left; left = Atomics.load(c, 1))
      if (Atomics.wait(c, 1, left, 30000) === 'timed-out') throw Error('kernel timeout');
    if (Atomics.load(c, 31)) throw Error('kernel failed');
    state = 'idle';
  }
  return { exports, dispatch, count, close };
}
