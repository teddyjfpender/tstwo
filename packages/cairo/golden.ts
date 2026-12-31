// Regenerate a standalone proof from the pinned VM input and compare the
// complete bincode against an independently generated reference digest.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

const cases: { name: string; program: object }[] = JSON.parse(
  brotliDecompressSync(readFileSync('packages/cairo/vectors/executions.json.br')).toString(),
);
const proofs: Record<string, { bytes: number; sha256: string }> = JSON.parse(
  readFileSync('packages/cairo/vectors/proofs.json', 'utf8'),
);
const names = process.argv.slice(2);
if (!names.length) names.push('bitwise');
// Keep the mapped files under a parent-owned directory on the configured
// disk so a killed prover cannot strand gigabytes of scratch space.
const dir = mkdtempSync(join(process.env.CAIRO_SCRATCH ?? '.', '.tstwo-cairo-golden-'));
try {
  for (const name of names) {
    const example = cases.find((v) => v.name === name);
    const expected = proofs[name];
    if (!example || !expected) throw Error('unknown Cairo fixture ' + name);
    const compiled = join(dir, name + '.json');
    const proof = join(dir, name + '.bin');
    writeFileSync(compiled, JSON.stringify(example.program));
    const canonical = name === 'pedersen' || name === 'all_builtins';
    const params = canonical
      ? 'packages/cairo/test-params-all.json'
      : 'packages/cairo/test-params.json';
    const source = process.env.COVERAGE_JOB ? 'target/coverage.mjs'
      : canonical ? 'standalone.ts' : 'target/standalone.mjs';
    const entry = [...(canonical ? ['--smol'] : []), 'packages/cairo/' + source];
    execFileSync(canonical ? 'bun' : 'node', [...entry, params, compiled, proof], {
      stdio: 'inherit',
      env: { ...process.env, CAIRO_SCRATCH: dir },
    });
    const binary = readFileSync(proof);
    const digest = createHash('sha256').update(binary).digest('hex');
    if (binary.length !== expected.bytes || digest !== expected.sha256)
      throw Error('unexpected ' + name + ' proof digest ' + digest);
    console.log('PASS', name, binary.length, digest);
    rmSync(proof);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
