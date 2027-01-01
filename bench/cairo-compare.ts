// Alternate fresh browser workers. Each process gets the matching JS,
// lane worker and WASM from one build. All inputs and checks are shared.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { arch, cpus, platform } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

type Measurement = {
  fixture: string;
  lowMemory: boolean;
  chromium: string;
  adapter?: object;
  lanes: number;
  bytes: number;
  parity: string;
  sha256: string;
  cold: boolean;
  ms: number;
  stages: [string, number][];
  readback: number;
  upload: number;
  publicBytes: number;
};

function median(times: number[]) {
  if (!times.length) throw Error('missing cold or warm run');
  const sorted = times.toSorted((a, b) => a - b);
  const m = sorted.length >> 1;
  return (sorted[m]! + sorted[(sorted.length - 1) >> 1]!) / 2;
}

export function summarize(samples: [Measurement[], Measurement[]]) {
  const reference = samples[0][0];
  if (!reference || samples[0].length !== samples[1].length) throw Error('unbalanced samples');
  const identity = ({ fixture, chromium, adapter, lanes, lowMemory, bytes, sha256, parity }: Measurement) =>
    ({ fixture, chromium, adapter, lanes, lowMemory, bytes, sha256, parity });
  for (const sample of samples.flat()) {
    if (!isDeepStrictEqual(identity(reference), identity(sample))) throw Error('mismatched proof, browser or backend');
    if (!Number.isFinite(sample.ms) || sample.ms <= 0) throw Error('invalid prover timing');
    if (![sample.upload, sample.readback, sample.publicBytes].every(n => Number.isSafeInteger(n) && n >= 0))
      throw Error('invalid byte count');
  }
  function compare(cold: boolean) {
    const [before, after] = samples.map(group => {
      const runs = group.filter(s => s.cold === cold);
      const ms = runs.map(s => s.ms);
      const stages = new Map<string, number[]>();
      for (const run of runs) {
        for (const [stage, time] of run.stages) {
          if (!stages.has(stage)) stages.set(stage, []);
          stages.get(stage)!.push(time);
        }
      }
      return {
        medianMs: median(ms), ms,
        medianStagesMs: Object.fromEntries([...stages].map(([key, times]) => [key, median(times)])),
        readback: median(runs.map(s => s.readback)),
        upload: median(runs.map(s => s.upload)),
        publicBytes: median(runs.map(s => s.publicBytes)),
      };
    });
    if (!before?.ms.length || before.ms.length !== after?.ms.length) throw Error('missing cold or warm run');
    return { before, after, speedup: before.medianMs / after.medianMs };
  }
  return { ...identity(reference), cold: compare(true), warm: compare(false) };
}

if (import.meta.main) {
  const { BEFORE, AFTER = 'kernels/target', CASE = 'all_opcode_components', LANES = '8',
    PUBLIC_ARCHIVE = 'kernels/target/public.bin', GPU = '0' } = process.env;
  if (!BEFORE || process.env.BROWSER_BUILD || process.env.COVERAGE_FILE)
    throw Error('provide BEFORE=<kernels/target> and unset BROWSER_BUILD and COVERAGE_FILE');
  if (GPU !== '0' && GPU !== '1') throw Error('expected GPU=0 or GPU=1');
  if (!['1', '2', '4', '8'].includes(LANES)) throw Error('expected LANES=1, 2, 4 or 8');
  if (CASE.includes(',')) throw Error('paired comparisons require a single case');
  const pairs = Number(process.env.PAIRS ?? 4), runs = Number(process.env.RUNS ?? 3);
  if (![pairs, runs].every(n => Number.isSafeInteger(n) && n >= 2)) throw Error('expected PAIRS and RUNS >= 2');
  const targets = [BEFORE, AFTER];
  const artifacts = targets.map(target => {
    const files = LANES === '1' ? ['stwo.wasm'] : ['threads.wasm', 'browser/core/src/stark/lane-worker.js'];
    files.push('browser/cairo/browser.js');
    return Object.fromEntries(files.map(file => [file, createHash('sha256')
      .update(readFileSync(target + '/' + file)).digest('hex')]));
  });
  const samples: [Measurement[], Measurement[]] = [[], []];
  for (let i = 0; i < pairs; i++) {
    for (const j of i % 2 ? [1, 0] : [0, 1]) {
      const output = execFileSync('node', ['bench/cairo-browser.mjs'], {
        env: { ...process.env, CASE, LANES, PUBLIC_ARCHIVE, KERNEL_BUILD: targets[j],
          RUNS: String(runs), GPU, HARDWARE: GPU },
        encoding: 'utf8',
      });
      const results: Measurement[] = output.split('\n').filter(s => s.startsWith('{')).map(s => JSON.parse(s));
      if (results.length !== runs || results.some((r, k) => r.cold !== (k === 0)))
        throw Error('incomplete browser results');
      console.error(i + 1, j ? 'after' : 'before', results.map(s => Math.round(s.ms)));
      samples[j]!.push(...results);
    }
  }
  const archive = createHash('sha256');
  for await (const chunk of createReadStream(PUBLIC_ARCHIVE)) archive.update(chunk);
  console.log(JSON.stringify({
    machine: { os: platform(), arch: arch(), cpu: cpus()[0]?.model },
    pairs, runs, publicArchiveBytes: statSync(PUBLIC_ARCHIVE).size, publicArchiveSha256: archive.digest('hex'), artifacts,
    ...summarize(samples),
  }, (_, v) => typeof v === 'number' ? Number(v.toFixed(3)) : v, 2));
}
