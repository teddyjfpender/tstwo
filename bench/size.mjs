import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
// Physical lines including comments and blank lines, excluding test/bench code.
const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'kernels', 'packages'],
  { encoding: 'utf8' }).trim().split('\n');
const counts = { core: 0, cairo: 0, kernels: 0 };
for (const path of paths) {
  let bucket;
  if (/^packages\/core\/(src\/.*|index)\.ts$/.test(path)) bucket = 'core';
  else if (/^packages\/cairo\/[^/]+\.ts$/.test(path) && !/(\.test|\/bench|\/golden)\.ts$/.test(path)) bucket = 'cairo';
  else if (/^kernels\/[^/]+\.asc$/.test(path)) bucket = 'kernels';
  else continue;
  const lines = readFileSync(path, 'utf8').split('\n');
  counts[bucket] += lines.length - Number(lines.at(-1) === '');
}
console.log({ ...counts, total: Object.values(counts).reduce((a,b) => a+b) });

// Count entire .ts inputs, even if the bundler drops some functions. Replace
// the Node-only schedule loader with data just as the browser build does.
import { buildSync } from 'esbuild';
for (const entryPoints of [['packages/core/src/compact.ts'], ['packages/core/src/compact.ts', 'packages/cairo/browser.ts', 'packages/core/src/stark/lane-worker.ts']]) {
  const { metafile } = buildSync({ entryPoints, bundle: true, write: false, metafile: true,
    platform: 'browser', outdir: 'out', format: 'esm', external: ['./components'] });
  const files = Object.keys(metafile.inputs).filter(f => f.endsWith('.ts'));
  const lines = files.reduce((sum, f) => {
    const rows = readFileSync(f, 'utf8').split('\n');
    return sum + rows.length - Number(rows.at(-1) === '');
  }, 0);
  console.log({ entryPoints, files: files.length, lines, withSimd: lines + counts.kernels });
}
