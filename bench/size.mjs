import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';
// Physical lines including comments and blank lines, excluding test/bench code.
const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'kernels', 'packages'],
  { encoding: 'utf8' }).split('\0').filter(existsSync);
function lineCount(path) {
  const lines = readFileSync(path, 'utf8').split('\n');
  return lines.length - Number(lines.at(-1) === '');
}
const counts = { core: 0, cairo: 0, kernels: 0 };
for (const path of paths) {
  let bucket;
  if (/^packages\/core\/(src\/.*|index)\.ts$/.test(path)) bucket = 'core';
  else if (/^packages\/cairo\/[^/]+\.ts$/.test(path) && !/(\.test|\/bench|\/golden)\.ts$/.test(path)) bucket = 'cairo';
  else if (/^kernels\/[^/]+\.asc$/.test(path)) bucket = 'kernels';
  else continue;
  counts[bucket] += lineCount(path);
}
console.log({ ...counts, total: Object.values(counts).reduce((a,b) => a+b) });

// Count whole TypeScript inputs, including functions dropped by tree shaking.
// The generated schedule is data, so this works before build:browser as well.
const compact = 'packages/core/src/compact.ts';
for (const entryPoints of [
  ['packages/core/src/verify.ts'],
  [compact],
  [compact, 'packages/cairo/browser.ts', 'packages/core/src/stark/lane-worker.ts'],
]) {
  const { metafile } = buildSync({ entryPoints, bundle: true, write: false, metafile: true,
    platform: 'browser', outdir: 'out', format: 'esm', external: ['#cairo-components'] });
  const files = Object.keys(metafile.inputs).filter(f => f.endsWith('.ts'));
  const lines = files.reduce((sum, path) => sum + lineCount(path), 0);
  const simd = entryPoints.includes(compact) ? { withSimd: lines + counts.kernels } : {};
  console.log({ entryPoints, files: files.length, lines, ...simd });
}
