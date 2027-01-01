import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert';
import { build as bundle } from 'esbuild';

const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } =
  JSON.parse(readFileSync('packages/core/package.json', 'utf8'));
deepStrictEqual({ ...dependencies, ...optionalDependencies, ...peerDependencies }, {});

function build() {
  const outputs = execFileSync('bun', ['bench/build-browser.ts'], {encoding:'utf8'}).trim().split('\n');
  const files = outputs.map(line => {
    const file = line.slice(0, line.lastIndexOf(' '));
    const name = file.split('/browser/').at(-1);
    const bytes = readFileSync(file);
    if (name === 'core/src/verify.js' && bytes.includes('@compute'))
      throw Error('WebGPU shader in verification bundle');
    return [name, createHash('sha256').update(bytes).digest('hex')];
  });
  deepStrictEqual(files.map(([name]) => name).sort(), [
    'cairo/browser.js', 'core/index.js', 'core/src/compact.js', 'core/src/stark/lane-worker.js', 'core/src/verify.js',
  ]);
  execFileSync('bun', ['kernels/build.ts'], { env: { ...process.env, STWO_THREADS: '1' } });
  for (const name of ['stwo', 'threads']) {
    const bytes = readFileSync('kernels/target/' + name + '.wasm');
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
    deepStrictEqual(imports, name === 'stwo' ? [] : [{ module: 'env', name: 'memory', kind: 'memory' }]);
    files.push([name + '.wasm', createHash('sha256').update(bytes).digest('hex')]);
  }
  return files;
}
const first = build();
deepStrictEqual(build(), first);
// Exercise public imports with a second bundler and no builder plugins.
// Cairo must resolve the browser schedule and avoid Node's fs and zlib.
const { metafile } = await bundle({
  entryPoints: ['@tstwo/cairo/browser', '@tstwo/core/verify'],
  bundle: true, platform: 'browser', format: 'esm', outdir: 'out',
  metafile: true, write: false,
});
const inputs = Object.keys(metafile.inputs);
deepStrictEqual(inputs.filter(path => path.endsWith('/components.json')), [
  'packages/cairo/target/components.json',
]);
console.log(first);
