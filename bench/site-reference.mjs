// Run against the built site and its actual module workers. Each backend
// starts cold in a new worker, then reuses that worker for the warm proofs.
// SITE_URL=http://127.0.0.1:4173 CASE=bitwise node bench/site-reference.mjs
// SWEEP=linear,words,iterations node bench/site-reference.mjs
import { cpus } from 'node:os';
import { chromium } from 'playwright-core';
import { cairoCase } from './cairo-cases.mjs';

const runs = Number(process.env.RUNS ?? 3);
const lanes = Number(process.env.LANES ?? 8);
if (!Number.isSafeInteger(runs) || runs < 1 || ![2, 4, 8].includes(lanes))
  throw Error('Expected RUNS >= 1 and LANES=2, 4 or 8');

const axes = process.env.SWEEP?.split(',').map(axis => axis.trim());
let generated;
if (axes) {
  if (process.env.CASE !== undefined) throw Error('Choose either CASE or SWEEP');
  const { sweeps } = await import('../packages/app/sweep.ts');
  if (new Set(axes).size !== axes.length || axes.some(axis => !Object.hasOwn(sweeps, axis)))
    throw Error('Select distinct sweeps from ' + Object.keys(sweeps).join(', '));
  generated = axes.flatMap(axis => sweeps[axis].sizes.map(size => `bitwise-${axis}-${size}`));
}

// This function runs in the site's browser context. Keep the timing and
// proof verification inside the shipped worker, outside Playwright.
async function measure(request) {
  const worker = new Worker('/bench/worker.js', { type: 'module' });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const results = [];
      let stage = 'starting worker';
      timer = setTimeout(() => reject(Error('Timeout while ' + stage)), 900_000);
      worker.onerror = event => reject(Error(event.message || 'Worker failed'));
      worker.onmessageerror = () => reject(Error('Invalid worker message'));
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') stage = data.stage;
        else if (data.type === 'error') reject(Error(data.message));
        else if (data.type === 'result') results.push(data);
        else if (data.type === 'done') resolve(results);
        else reject(Error('Unexpected worker response'));
      };
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  await page.goto(new URL('/', process.env.SITE_URL ?? 'http://127.0.0.1:4173').href);
  const available = await page.evaluate(async () => {
    if (!crossOriginIsolated) throw Error('Site must be cross-origin isolated to benchmark parallel SIMD');
    const response = await fetch('/bench/cases.json');
    if (!response.ok) throw Error('Could not load the benchmark suite');
    return (await response.json()).map(c => c.id);
  });
  if (generated && !available.includes('bitwise')) throw Error('Missing bitwise template for generated programs');
  const selected = generated ?? process.env.CASE?.split(',').map(id => id.trim()) ?? available;
  if (!generated && (!selected.length || new Set(selected).size !== selected.length || selected.some(id => !available.includes(id))))
    throw Error('Select distinct programs from ' + available.join(', '));

  const cases = {};
  for (const id of selected) {
    let expected = generated ? undefined : cairoCase(id).expected;
    if (!generated && !expected) throw Error('Missing Rust reference for ' + id);
    const rows = [];
    for (const backend of ['simd', 'parallel', 'webgpu']) {
      const count = backend === 'simd' ? 1 : lanes;
      console.error(id, backend, count, 'lanes');
      const results = await page.evaluate(measure, { id, backend, lanes: count, runs });
      if (results.length !== runs) throw Error('Incomplete benchmark');
      for (const [i, row] of results.entries()) {
        if (row.run !== i + 1 || row.lanes !== count || (backend === 'webgpu') !== !!row.adapter)
          throw Error('Unexpected run or backend');
        // Each generated program has its own replay-verified SIMD baseline.
        // Keep it for every repetition and backend at this exact size.
        if (!Number.isSafeInteger(row.bytes) || row.bytes <= 0 || !/^[0-9a-f]{64}$/.test(row.sha256))
          throw Error('Invalid proof digest for ' + id);
        expected ??= { bytes: row.bytes, sha256: row.sha256 };
        if (row.bytes !== expected.bytes || row.sha256 !== expected.sha256)
          throw Error('Proof differs from the ' + (generated ? 'SIMD baseline' : 'Rust reference') + ' for ' + id);
        for (const key of ['vmMs', 'proveMs', 'verifyMs']) {
          if (!Number.isFinite(row[key]) || row[key] < 0) throw Error('Invalid timing for ' + key);
          row[key] = Number(row[key].toFixed(3));
        }
        rows.push({ id, backend, ...row });
      }
      console.error('Verified proof times (ms)', results.map(row => row.proveMs));
    }
    cases[id] = rows;
  }
  console.log(JSON.stringify({ machine: cpus()[0].model, browser: 'Chrome ' + browser.version(), cases }, null, 2));
} finally {
  await browser.close();
}
