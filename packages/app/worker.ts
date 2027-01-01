/// <reference types="@webgpu/types" />
import type { VmOutput } from '@tstwo/cairo';
import type * as BrowserProver from '@tstwo/cairo/browser';
import {
  checkRequest, hardwareLabel, proofDigestCheck, transfers, type BenchmarkRequest, type WorkerMessage,
} from './protocol';
import { selectFixture, type Fixture } from './sweep';
import { bookPoint } from './book-sweeps';
import { partCount } from './part-count';
import { measureParts, publicOutput, type ProgramStream } from './proof-parts';
import { programParts } from './book-programs';
import { hashParts } from './book-hash';
import { doublingParts } from './book-ec';

type ProvingModule = typeof BrowserProver;
type VmModule = { execute(module: WebAssembly.Module, program: unknown): VmOutput };
declare const self: {
  onmessage: ((event: MessageEvent<BenchmarkRequest>) => void) | null;
  postMessage(message: WorkerMessage): void;
  navigator: { gpu?: GPU };
  crossOriginIsolated: boolean;
};

const asset = (name: string) => new URL(name, import.meta.url).href;

async function load(name: string) {
  const response = await fetch(asset(name));
  if (!response.ok) throw Error('Could not load ' + name + ' (HTTP ' + response.status + ')');
  return response;
}

async function bytes(name: string) {
  return new Uint8Array(await (await load(name)).arrayBuffer());
}

async function fixture(id: string) {
  const point = bookPoint(id);
  if (point) {
    const { axis, size } = point;
    const programs = (): ProgramStream => {
      if (axis === 'ec') return doublingParts(size);
      if (axis === 'sha2' || axis === 'sha2-chain' || axis === 'sha3' || axis === 'sha3-chain')
        return hashParts(axis, size);
      return programParts(axis, size);
    };
    return { programs, parts: partCount(axis, size), expected: undefined };
  }
  const cases = await (await load('cases.json')).json() as Fixture[];
  const { program, expected } = selectFixture(cases, id);
  function* programs(): ProgramStream { yield program; }
  return { programs, parts: 1, expected };
}

// One dedicated worker per backend. Intercept only this worker's selection
// so CPU jobs open no GPU device and hardware jobs check the real adapter.
async function session(cairo: ProvingModule, frontier: Uint8Array, gpu: boolean) {
  const navigator = self.navigator;
  let adapter: string | undefined;
  if (gpu) {
    const api = navigator.gpu;
    if (!api) throw Error('WebGPU is unavailable in this worker');
    const requestAdapter = api.requestAdapter.bind(api);
    api.requestAdapter = async options => {
      const selected = await requestAdapter(options);
      if (selected) adapter = hardwareLabel(selected);
      return selected;
    };
  } else Object.defineProperty(navigator, 'gpu', { value: undefined });
  const prover = await cairo.createCairoProver(false, { frontier, required: gpu });
  return { prover, adapter };
}

async function benchmark(request: BenchmarkRequest) {
  checkRequest(request);
  const { id, backend, lanes, runs } = request;
  if (lanes > 1 && (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined'))
    throw Error('Parallel SIMD needs a cross-origin isolated page');
  self.postMessage({ type: 'progress', stage: 'Loading benchmark assets', run: 1 });
  // Import the deployed bundle once so the prover and kernel registry are
  // the same instance. Asset loads and device setup are outside all timers.
  const [cairo, vm, module, frontier, kernels, { programs, parts, expected }] = await Promise.all([
    import(asset('browser.js')) as Promise<ProvingModule>,
    import(asset('vm.mjs')) as Promise<VmModule>,
    bytes(bookPoint(id) ? 'book.wasm' : 'cairo.wasm').then(data => WebAssembly.compile(data)),
    bytes('frontier.bin'),
    bytes(lanes === 1 ? 'stwo.wasm' : 'threads.wasm'),
    fixture(id),
  ]);
  const params = { powBits: 8, queries: 18 };
  try {
    self.postMessage({ type: 'progress', stage: 'Preparing the prover', run: 1 });
    if (lanes === 1) cairo.enableProverKernels(kernels);
    else await cairo.enableParallelKernels(kernels, asset('lane-worker.js'), lanes);
    const { prover, adapter } = await session(cairo, frontier, backend === 'webgpu');
    try {
      const checkDigest = proofDigestCheck(expected);
      for (let run = 1; run <= runs; run++) {
        const result = await measureParts(programs(), parts, async (program, part) => {
          const compiled = new TextEncoder().encode(JSON.stringify(program));
          const progress = (stage: string) => self.postMessage({ type: 'progress', run, stage, part });
          const before = { ...prover.stats };
          progress('Running Cairo VM');
          const vmStart = performance.now();
          const output = vm.execute(module, program);
          const vmMs = performance.now() - vmStart;

          progress(run === 1 && part === 1 ? 'Preparing public data' : 'Proving');
          const proveStart = performance.now();
          const { json, bincode } = await prover.prove(output, { ...params, progress });
          const proveMs = performance.now() - proveStart;
          const counters = transfers(backend, before, prover.stats);

          progress('Verifying execution');
          const verifyStart = performance.now();
          cairo.checkCairoExecution(compiled, json, { ...params, pedersen: false });
          const verifyMs = performance.now() - verifyStart;
          progress('Checking proof digest');
          return {
            vmMs, proveMs, verifyMs, bincode, ...counters, steps: output.relocatable_trace.length,
            output: bookPoint(id) ? publicOutput(output) : [],
          };
        });
        checkDigest(result);
        self.postMessage({ type: 'result', run, lanes, adapter, ...result });
      }
    } finally {
      prover.close();
    }
  } finally {
    cairo.disableProverKernels();
  }
}

self.onmessage = ({ data }) => {
  self.onmessage = null;
  void benchmark(data).then(
    () => self.postMessage({ type: 'done' }),
    error => self.postMessage({ type: 'error', message: error instanceof Error ? error.message : 'Benchmark failed' }),
  );
};
