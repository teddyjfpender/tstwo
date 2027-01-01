import coverage from 'istanbul-lib-coverage';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const read = path => JSON.parse(readFileSync('coverage/' + path, 'utf8'));
const original = read('inventory.json');
const merged = coverage.createCoverageMap(structuredClone(original));
const snapshots = readdirSync('coverage/runs').filter(n => n.endsWith('.json'));
for (const name of snapshots) {
  const snapshot = read('runs/' + name);
  if (!Object.keys(snapshot).length) throw Error('empty snapshot ' + name);
  for (const [path, data] of Object.entries(snapshot)) {
    for (const key of ['statementMap', 'fnMap', 'branchMap'])
      if (!isDeepStrictEqual(data[key], original[path]?.[key])) throw Error('stale coverage for ' + path);
  }
  merged.merge(snapshot);
}
writeFileSync('coverage/merged.json', JSON.stringify(merged));
for (const path of merged.files().sort()) {
  const file = merged.fileCoverageFor(path), lines = file.getUncoveredLines();
  const functions = Object.keys(file.f).filter(i => !file.f[i]).map(i => file.fnMap[i].decl.start.line);
  if (lines.length || functions.length) console.log(path, 'lines', lines.join(','), 'functions at', functions.join(','));
}
const { lines, functions, branches } = merged.getCoverageSummary();
console.log({ files: merged.files().length, lines, functions, branches });
if (process.argv.includes('--strict')) {
  for (const job of ['default', 'simd', 'browser-0', 'browser-1', 'limits-0', 'usage-0', 'node-0', 'archive-0', 'cairo-browser', 'cairo-gpu', 'mapped-0'])
    if (!snapshots.includes(job + '.json')) throw Error('missing coverage for ' + job);
  if (!lines.total || !functions.total || lines.covered !== lines.total || functions.covered !== functions.total)
    process.exitCode = 1;
}
