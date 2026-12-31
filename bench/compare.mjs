// Both bundles run in the same V8 process on the same inputs. Alternate the
// order to reduce bias from CPU clock drift. Verification is outside timing.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cpus } from 'node:os';
const count = Number(process.env.RUNS ?? 21);
if (!Number.isInteger(count) || count < 1) throw Error('invalid RUNS');
const variants = await Promise.all(process.argv.slice(2).map(file => import(pathToFileURL(file))));
if (variants.length !== 2) throw Error('expected two ESM bundles');
const wasm = readFileSync('kernels/target/stwo.wasm');
for (const v of variants) v.enableProverKernels(wasm);
const median = xs => [...xs].sort((a,b) => a-b)[Math.floor(xs.length/2)];
const results = {};
for (const {name, air, trace, config, preprocessed} of variants[1].cases()) {
  const reference = readFileSync('test-equivalence/stark/vectors/' + name + '.bin');
  const times = [[], []];
  for (let i = -5; i < count; i++) {
    for (const j of (i & 1) ? [0,1] : [1,0]) {
      const v = variants[j];
      const start = performance.now();
      const proof = v.prove(air, trace, config, preprocessed);
      const ms = performance.now() - start;
      v.verifyOrThrow(air, proof, config);
      if (!reference.equals(proof)) throw Error(name + ' Rust mismatch');
      if (i >= 0) times[j].push(ms);
    }
  }
  const [before, after] = times.map(median);
  results[name] = { before, after, speedup: before / after, times };
  console.error(name, before.toFixed(3), after.toFixed(3), (before / after).toFixed(2));
}
console.log(JSON.stringify({runtime:process.version, cpu:cpus()[0].model, count, results}, null, 2));
