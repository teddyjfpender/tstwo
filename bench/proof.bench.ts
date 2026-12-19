import { prove, verifyOrThrow } from '../packages/core/index';
import { cases } from '../test-equivalence/stark/cases';
import { readFileSync } from 'node:fs';

const count = Number(process.env.RUNS ?? 9);
if (!Number.isInteger(count) || count < 1) throw new Error('invalid RUNS');
const median = (a: number[]) => a.sort((a, b) => a - b)[Math.floor(a.length / 2)]!.toFixed(3);
for (const { name, air, trace, config, preprocessed } of cases()) {
  if (process.env.CASE && name !== process.env.CASE) continue;
  const rust = readFileSync(
    new URL('../test-equivalence/stark/vectors/' + name + '.bin', import.meta.url),
  );
  const proving: number[] = [],
    verifying: number[] = [];
  for (let i = -3; i < count; i++) {
    const start = performance.now();
    const bytes = prove(air, trace, config, preprocessed);
    const mid = performance.now();
    verifyOrThrow(air, bytes, config);
    const end = performance.now();
    if (!rust.equals(bytes)) throw new Error(name + ' differs from Rust');
    if (i >= 0) {
      proving.push(mid - start);
      verifying.push(end - mid);
    }
  }
  console.log(
    name,
    trace[0]!.length + ' rows',
    trace.length + ' cols',
    rust.length + ' bytes',
    median(proving) + ' ms prove',
    median(verifying) + ' ms verify',
  );
}
