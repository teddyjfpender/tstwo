import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert';

const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } =
  JSON.parse(readFileSync('packages/core/package.json', 'utf8'));
deepStrictEqual({ ...dependencies, ...optionalDependencies, ...peerDependencies }, {});

function build() {
  const outputs = execFileSync('bun', ['bench/build-browser.ts'], {encoding:'utf8'}).trim().split('\n');
  if (outputs.length !== 4) throw Error('expected four browser entry points');
  const files = outputs.map(line => {
    const file = line.slice(0, line.lastIndexOf(' '));
    return [file.split('/browser/').at(-1), createHash('sha256').update(readFileSync(file)).digest('hex')];
  });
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
console.log(first);
