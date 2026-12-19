import { readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';
import {
  adaptCairo,
  encodeCairoInput,
  proveCairo,
  verifyCairoOrThrow,
  runNative,
  checkout,
  type CairoOptions,
} from './index';
const dir = resolve(process.env.CAIRO_REF ?? checkout),
  root = join(dir, 'test_data');
const opts: CairoOptions = {
  params: process.env.CAIRO_PARAMS ?? fileURLToPath(new URL('./test-params.json', import.meta.url)),
  executable: join(dir, 'target/release/tstwo_cairo'),
  scratch: process.env.CAIRO_SCRATCH,
};
const tmp = mkdtempSync(join(resolve(opts.scratch ?? process.cwd()), '.tstwo-bench-'));
const file = (s: string) => join(tmp, s);
const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1]!;
try {
  for (const name of readdirSync(root).sort()) {
    const program = join(root, name, 'compiled.json');
    if (!existsSync(program)) continue;
    runNative(opts, 'vm', program, file('vm'));
    runNative(opts, 'adapt', program, file('ref'));
    const vm = JSON.parse(readFileSync(file('vm'), 'utf8'));
    const ref = readFileSync(file('ref'), 'utf8');
    const times: number[] = [];
    for (let i = -5; i < 30; i++) {
      const begin = performance.now(),
        witness = adaptCairo(vm),
        elapsed = performance.now() - begin;
      if (i >= 0) times.push(elapsed);
      if (encodeCairoInput(witness) !== ref) throw new Error('adapter mismatch on ' + name);
    }
    runNative(opts, 'adapter-bench', file('vm'), file('times'));
    console.log(
      name,
      vm.relocatable_trace.length,
      ref.length,
      'bytes TS',
      median(times).toFixed(3),
      'ms Rust',
      (median(JSON.parse(readFileSync(file('times'), 'utf8'))) / 1e6).toFixed(3),
      'ms',
    );
  }
  if (!process.argv.includes('--frontend-only')) {
    const name = process.env.CAIRO_CASE ?? 'test_prove_verify_all_opcode_components';
    const program = join(root, name, 'compiled.json');
    const begin = performance.now();
    runNative(opts, 'direct', program, file('direct'));
    const rust = performance.now() - begin;
    const t = performance.now(),
      out = proveCairo(program, opts),
      hybrid = performance.now() - t;
    assert(readFileSync(file('direct')).equals(out.proof));
    assert(readFileSync(file('direct.bin')).equals(out.stark));
    assert(readFileSync(file('direct.full.bin')).equals(out.bincode));
    writeFileSync(file('ts.bin'), out.bincode);
    runNative(opts, 'verify-bin', file('ts.bin'), file('verified'));
    const reference = JSON.parse(readFileSync(file('direct'), 'utf8'));
    const expected = {
      publicData: reference.claim.public_data,
      preprocessedRoot: Uint8Array.from(reference.stark_proof.commitments[0]),
    };
    verifyCairoOrThrow(program, out.proof, opts, expected);
    assert.throws(
      () =>
        verifyCairoOrThrow(program, out.proof, opts, {
          ...expected,
          preprocessedRoot: new Uint8Array(32),
        }),
      /unexpected Cairo statement/,
    );
    console.log(
      name,
      out.proof.length,
      'JSON bytes',
      out.bincode.length,
      'Cairo bincode bytes',
      out.stark.length,
      'inner STARK bytes',
      rust.toFixed(1),
      'ms Rust',
      hybrid.toFixed(1),
      'ms hybrid',
    );
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
