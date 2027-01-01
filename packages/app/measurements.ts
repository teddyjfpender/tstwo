import type { Backend, BenchmarkResult } from './protocol';

export const names = {
  simd: 'WASM SIMD',
  parallel: 'Parallel SIMD',
  webgpu: 'WebGPU + SIMD',
} as const;
export const backends: Backend[] = ['simd', 'parallel', 'webgpu'];
export const fixtures = new Map([
  ['all_opcode_components', 'All opcode components'],
  ['bitwise', 'Bitwise'],
  ['poseidon', 'Poseidon'],
  ['range_check_bits_96', 'Range check · 96 bits'],
  ['range_check_bits_128', 'Range check · 128 bits'],
  ['add_mod', 'Modular addition'],
  ['mul_mod', 'Modular multiplication'],
]);
export type Sample = BenchmarkResult & { id: string; backend: Backend };
export type Failure = { id: string; backend: Backend; message: string };

export function median(samples: number[]) {
  if (!samples.length) throw Error('Missing benchmark samples');
  const sorted = [...samples].sort((a, b) => a - b);
  const m = sorted.length >> 1;
  return (sorted[m]! + sorted[(sorted.length - 1) >> 1]!) / 2;
}

/** Each backend starts in a fresh worker. Cold and warm calls never share a median. */
export function summaries(samples: Sample[], id: string, warm: boolean) {
  const selected = samples.filter(s => s.id === id && (s.run > 1) === warm);
  return backends.flatMap(backend => {
    const runs = selected.filter(s => s.backend === backend);
    const first = runs[0];
    if (!first) return [];
    return [{
      ...first,
      count: runs.length,
      vmMs: median(runs.map(r => r.vmMs)),
      proveMs: median(runs.map(r => r.proveMs)),
      verifyMs: median(runs.map(r => r.verifyMs)),
      upload: median(runs.map(r => r.upload)),
      readback: median(runs.map(r => r.readback)),
    }];
  });
}

export function laneCount(threads: number, isolated: boolean) {
  if (!isolated || threads < 2) return 1;
  return threads >= 8 ? 8 : threads >= 4 ? 4 : 2;
}
