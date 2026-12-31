// Perturb one scheduling decision per fresh Bun process. Never edit the workspace.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { plugin } from 'bun';

const cases = [
  ['count < 2', 'count < 1'],
  ['count > 8', 'count > 16'],
  ['count & (count - 1)', 'false'],
  ["state = 'closed'", "state = 'idle'"],
  ["state = 'busy'", "state = 'idle'"],
  ['workers.splice(0)', 'workers'],
  ['!Number.isSafeInteger(n)', 'false'],
  ['n <= 0', 'n < 0'],
  ['4 * count', '2 * count'],
  ['args.length > 25', 'args.length > 26'],
  ['count - 1);\n    Atomics.add', 'count);\n    Atomics.add'],
  ['if (Atomics.load(c, 31))', 'if (false)'],
  ['start * 32', 'start * 16'],
  ['end - start', 'end - start - 4'],
  ['Atomics.store(c, 31, 1)', 'Atomics.store(c, 31, 0)'],
];
const source = readFileSync('packages/core/src/stark/lanes.ts', 'utf8');
if (process.env.LANE_MUTANT === 'control') {
  // Unmodified baseline.
} else if (process.env.LANE_MUTANT) {
  const [from, to] = cases[Number(process.env.LANE_MUTANT) - 1];
  plugin({
    name: 'lane-mutant',
    setup(build) {
      build.onLoad({ filter: /\/stark\/lanes\.ts$/ }, () => ({
        contents: source.replace(from, to),
        loader: 'ts',
      }));
    },
  });
} else {
  for (const [i, [from]] of cases.entries()) {
    if (source.split(from).length !== 2) throw Error('stale scheduling edit ' + from);
    if (!i) {
      const control = run(0);
      if (control.status || !control.stderr.includes('1 pass')) throw Error(control.stderr);
    }
    const check = run(i + 1);
    if (check.status !== 1 || !check.stderr.includes('(fail) lane model'))
      throw Error('unconfirmed mutation ' + from + '\n' + check.stderr);
  }
  console.log(cases.length + '/' + cases.length + ' scheduling mutations detected');
}
function run(index) {
  return spawnSync(
    process.execPath,
    ['test', '--preload', import.meta.path, 'packages/core/test/lanes.test.ts'],
    {
      env: { ...process.env, LANE_MUTANT: index ? String(index) : 'control' },
      encoding: 'utf8',
      timeout: 15000,
    },
  );
}
