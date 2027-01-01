import { brotliDecompressSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// Resolve the same browser condition in Bun and third-party bundlers.
// Node and Bun at runtime keep the smaller compressed schedule on disk.
mkdirSync('packages/cairo/target', { recursive: true });
writeFileSync('packages/cairo/target/components.json',
  brotliDecompressSync(readFileSync('packages/cairo/protocol/components.br')));

const build = await Bun.build({
  entrypoints: [
    'packages/core/src/stark/lane-worker.ts',
    'packages/cairo/browser.ts',
    'packages/core/index.ts',
    'packages/core/src/compact.ts',
    'packages/core/src/verify.ts',
  ],
  outdir: 'kernels/target/browser',
  target: 'browser',
  format: 'esm',
  minify: true,
});
if (!build.success) throw new AggregateError(build.logs);
for (const output of build.outputs) console.log(output.path, output.size);
