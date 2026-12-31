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
  return outputs.map(line => {
    const file = line.slice(0, line.lastIndexOf(' '));
    return [file.split('/browser/').at(-1),createHash('sha256').update(readFileSync(file)).digest('hex')];
  });
}
const first = build();
deepStrictEqual(build(), first);
console.log(first);
