// node bench/import-stwo-book.mjs /path/to/stwo-book/src/benchmarks/index.md > packages/app/book-data.json
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const commit = 'c2db2af18d87abb3f944a53d8c06e7b0f169c67f';
const source = {
  title: 'zkSecurity · Stwo Book',
  url: `https://github.com/zksecurity/stwo-book/blob/${commit}/src/benchmarks/index.md`,
  commit,
  benchmarkCommit: 'f27856ec17fbd9e85ec31cba9c2cb9e96d8dd08f',
  date: '2025-07-03',
  cpu: 'AMD EPYC-Rome Processor',
  threads: 48,
  memoryGB: 184.25,
};

const workloads = {
  Fibonacci: 'fib', Sha2: 'sha2', 'Sha2-Chain': 'sha2-chain', Sha3: 'sha3', 'Sha3-Chain': 'sha3-chain',
  BLAKE: 'blake', 'BLAKE-Chain': 'blake-chain', 'Matrix Multiplication': 'mat-mul', 'Elliptic Curve Addition': 'ec',
};
// Keep the published values. In zksecurity/zkvm-benchmarks at benchmarkCommit,
// scripts/analyze.py uses bytes / 1000 and scripts/bench.sh uses bytes / 1024³.
const metrics = {
  'Prover Time (s)': 'proveS', 'Verifier Time (ms)': 'verifyMs', 'Proof Size (KB)': 'proofKB',
  'Cycle Count': 'cycles', 'Peak Memory (GB)': 'memoryGB',
};

function value(cell) {
  if (cell === '💾') return 'oom';
  if (cell === '❌') return 'error';
  assert.match(cell, /^\d+(?:\.\d+)?$/);
  return Number(cell);
}

function parseCase(tables) {
  const series = {};
  let inputs;
  for (const table of tables) {
    const [title, ...lines] = table.trim().split('\n');
    const metric = metrics[title.trim()];
    assert(metric, 'Unexpected metric ' + title);
    const [header, , ...rows] = lines.filter(line => line.startsWith('|'))
      .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
    assert.equal(header[0], 'n');
    assert(rows.length && rows.every(row => row.length === header.length));
    const sizes = rows.map(row => Number(row[0]));
    if (!inputs) {
      inputs = sizes;
      for (const system of header.slice(1)) series[system] = {};
    }
    assert.deepEqual(sizes, inputs);
    // Cycle counts omit OpenVM. Match by heading to keep the remaining systems aligned.
    for (const [system, results] of Object.entries(series)) {
      const column = header.indexOf(system);
      results[metric] = rows.map(row => column < 0 ? null : value(row[column]));
    }
  }
  for (const results of Object.values(series)) assert.deepEqual(Object.keys(results), Object.values(metrics));
  return { inputs, series };
}

if (process.argv.length !== 3) throw Error('Pass the local Stwo Book src/benchmarks/index.md path');
const markdown = readFileSync(process.argv[2], 'utf8').replaceAll('\r\n', '\n');
assert.equal(createHash('sha256').update(markdown).digest('hex'),
  '5ea00b88af5e09ae11867b75c4950bbf310744fdf4518fad5c346569840970e1', 'Expected ' + source.url);
const cases = {};
for (const section of markdown.split(/^## /m)) {
  const [intro, ...tables] = section.split(/^### /m);
  const id = workloads[intro.split('\n')[0]];
  if (id) cases[id] = parseCase(tables);
}
assert.deepEqual(Object.keys(cases), Object.values(workloads));
// Keep each numeric series on one line for review.
console.log(JSON.stringify({ source, cases }, null, 2).replace(/\[[^\]]*\]/g, array => JSON.stringify(JSON.parse(array))));
