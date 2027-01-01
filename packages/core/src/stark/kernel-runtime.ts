import type { HashOp } from './kernel-ops';
import { createLanes } from './lanes';
// Only trusted, locally built kernels belong here. The verifier never loads
// code from a proof. The default prover does not require WebAssembly.
type HashKernel = (src: number, dst: number, n: number) => void;
interface Exports extends Partial<Record<HashOp, HashKernel>> {
  grindRange: (
    first: number,
    last: number,
    src: number,
    hi: number,
    lo: number,
    mask: number,
  ) => number;
  transformRange: (...args: number[]) => number;
  mergeRange?: (...args: number[]) => number;
  airRange?: (...args: number[]) => number;
  hashRows?: (src: number, dst: number, n: number, words: number) => void;
  treeRange?: (...args: number[]) => number;
  domainRange?: (...args: number[]) => number;
  inverseRange?: (...args: number[]) => number;
  sampleRange?: (...args: number[]) => number;
  packedQuotientRange?: (...args: number[]) => number;
  scanRange?: (...args: number[]) => number;
  sampleBlock: (poly: number, terms: number, n: number, out: number) => void;
  appendGroup: (n: number, prev: number, out: number, power: number) => void;
  prepareTable?: (buf: number, fixed: number, count: number, dst: number) => number;
  tableRange?: (...args: number[]) => number;
  tableAir: (
    n: number,
    fixed: number,
    count: number,
    step: number,
    buf: number,
    scale: number,
  ) => void;
  column: (op: number, dest: number, a: number, b: number, n: number) => void;
  accumulate: (
    out: number,
    src: number,
    n: number,
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  normalize: (out: number, n: number, offset: number, count: number, scalar: number) => void;
  foldLayer: (
    n: number,
    alpha: number,
    line: number,
    circle: number,
    x: number,
    y: number,
    out: number,
  ) => void;
  quotient: (
    n: number,
    w: number,
    constants: number,
    x: number,
    y: number,
    rows: number,
    temp: number,
    out: number,
    columnMajor: number,
  ) => number;
  memory: { buffer: ArrayBuffer; grow: (pages: number) => number };
  transform: (
    src: number,
    tw: number,
    n: number,
    inverse: number,
    normalizer: number,
    used: number,
  ) => void;
}
export let active: Exports | undefined;
export let pool: Awaited<ReturnType<typeof createLanes>> | undefined;
export async function enableParallelKernels(bytes: Uint8Array, url: string, count: number) {
  if (!littleEndian) throw Error('accelerator requires little-endian host');
  const next = await createLanes(bytes, url, count);
  pool?.close();
  pool = next;
  active = next.exports as unknown as Exports;
}
export const base = 65536;
export const maxBytes = 128 * 1024 * 1024;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
export function enableProverKernels(bytes: Uint8Array) {
  if (!littleEndian) throw Error('accelerator requires little-endian host');
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bytes)));
  for (const name of [
    'column',
    'accumulate',
    'normalize',
    'hash4',
    'hash8',
    'hash16',
    'hash20',
    'transform',
    'foldLayer',
    'quotient',
  ])
    if (typeof wasm.exports[name] !== 'function') throw Error('invalid prover kernel');
  disableProverKernels();
  active = wasm.exports as unknown as Exports;
}
export function disableProverKernels() {
  pool?.close();
  pool = undefined;
  active = undefined;
}
export const usingKernels = () => active !== undefined;
export function scratch(n: number) {
  const mem = active!.memory;
  const delta = base + n - mem.buffer.byteLength;
  if (delta > 0) mem.grow(Math.ceil(delta / 65536));
  return mem.buffer;
}
