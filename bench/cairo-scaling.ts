import { execFileSync } from 'node:child_process';
import { arch, cpus, platform } from 'node:os';
import { cairoCase, suite } from './cairo-cases.mjs';
import { adaptCairo } from '../packages/cairo/adapter';
import { executeCairo } from '../packages/cairo/vm';
import { expandWitness } from '../packages/cairo/witness';
import { batches } from '../packages/core/src/stark/logup';

// Inspect in a different process from the timed browser worker. Never pass
// the VM result, the witness, or a prepared proof into the measurement.
function shape(fixture: string) {
  const { program } = cairoCase(fixture);
  const bytes = Buffer.from(JSON.stringify(program));
  const vm = executeCairo(bytes);
  const { components } = expandWitness(adaptCairo(vm));
  let traceCells = 0, interactionCells = 0, paddedRows = 0, largestCells = 0, largest = '';
  for (const { name, cols, p } of components) {
    const rows = 2 ** p.log, cells = cols.length * rows;
    paddedRows += rows;
    traceCells += cells;
    interactionCells += 4 * batches(p) * rows;
    if (cells > largestCells) {
      largest = name;
      largestCells = cells;
    }
  }
  return { words: vm.relocatable_memory[0]!.length, programBytes: bytes.length,
    steps: vm.relocatable_trace.length, components: components.length,
    paddedRows, traceCells, interactionCells, largest, largestCells };
}

const machine = { os: platform(), arch: arch(), cpu: cpus()[0]?.model };
const selected = process.argv.slice(2);
for (const fixture of selected.length ? selected : suite) {
  if (!suite.includes(fixture)) throw Error('unsupported scaling case ' + fixture);
  const dimensions = shape(fixture);
  if (process.env.SHAPES_ONLY === '1') {
    console.log(JSON.stringify({ fixture, ...dimensions }));
    continue;
  }
  const output = execFileSync('node', ['bench/cairo-browser.mjs'], {
    env: { ...process.env, CASE: fixture }, encoding: 'utf8',
  });
  const lines = output.split('\n').filter(line => line.startsWith('{'));
  if (lines.length !== Number(process.env.RUNS ?? 2)) throw Error('missing results for ' + fixture);
  for (const [run, line] of lines.entries())
    console.log(JSON.stringify({ machine, run, ...JSON.parse(line), ...dimensions }));
}
