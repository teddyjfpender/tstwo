import { brotliDecompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const build = await Bun.build({
  entrypoints: ['packages/core/src/stark/lane-worker.ts', 'packages/cairo/browser.ts', 'packages/core/index.ts', 'packages/core/src/compact.ts'],
  outdir: 'kernels/target/browser',
  target: 'browser',
  format: 'esm',
  minify: true,
  plugins: [{
    name: 'embed-cairo-schedule',
    setup(builder) {
      builder.onLoad({ filter: /\/cairo\/components\.ts$/ }, () => ({
        contents: brotliDecompressSync(readFileSync('packages/cairo/protocol/components.br')).toString(),
        loader: 'json',
      }));
    },
  }],
});
if (!build.success) throw new AggregateError(build.logs);
for (const output of build.outputs) console.log(output.path, output.size);
