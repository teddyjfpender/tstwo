// Run against the built site and its actual module workers. Each backend
// starts cold in a new worker, then reuses that worker for the warm proofs.
// SITE_URL=http://127.0.0.1:4173 CASE=bitwise node bench/site-reference.mjs
// SWEEP=linear,words,iterations node bench/site-reference.mjs
// SWEEP=fib SIZES=32768,65536,131072 node bench/site-reference.mjs
// Full hash sweeps can take hours. Choose SIZES for a smaller run.
// SWEEP=linear SIZES=64,256 BACKENDS=parallel,webgpu RUNS=1 node bench/site-reference.mjs
// SIZES filters each sweep in configured order. The first selected backend
// supplies the digest for generated inputs. CASE always uses the pinned Rust digest.
import { cpus } from 'node:os';
import { chromium } from 'playwright-core';
import { cairoCase } from './cairo-cases.mjs';

const runs = Number(process.env.RUNS ?? 3);
const lanes = Number(process.env.LANES ?? 8);
if (!Number.isSafeInteger(runs) || runs < 1 || ![2, 4, 8].includes(lanes))
  throw Error('Expected RUNS >= 1 and LANES=2, 4 or 8');

function selection(name, choices) {
  const values = process.env[name]?.split(',').map(value => value.trim()) ?? choices;
  if (!values.length || new Set(values).size !== values.length || values.some(value => !value || !choices.includes(value)))
    throw Error('Select distinct ' + name + ' values from ' + choices.join(', '));
  return values;
}

const backends = selection('BACKENDS', ['simd', 'parallel', 'webgpu']);
let generated;
const partCounts = new Map();
if (process.env.SWEEP !== undefined) {
  if (process.env.CASE !== undefined) throw Error('Choose either CASE or SWEEP');
  const { sweeps } = await import('../packages/app/sweep.ts');
  const { bookSweeps } = await import('../packages/app/book-sweeps.ts');
  const { partCount } = await import('../packages/app/part-count.ts');
  const all = { ...sweeps, ...bookSweeps };
  const axes = selection('SWEEP', Object.keys(all));
  const available = new Set(axes.flatMap(axis => all[axis].sizes.map(String)));
  const sizes = selection('SIZES', [...available]);
  generated = axes.flatMap(axis => {
    const points = all[axis].sizes.filter(size => sizes.includes(String(size)));
    if (!points.length) throw Error('No selected SIZES for ' + axis);
    const prefix = Object.hasOwn(bookSweeps, axis) ? 'book' : 'bitwise';
    return points.map(size => {
      const id = `${prefix}-${axis}-${size}`;
      partCounts.set(id, partCount(axis, size));
      return id;
    });
  });
} else if (process.env.SIZES !== undefined || process.env.BACKENDS !== undefined) {
  throw Error('SIZES and BACKENDS require SWEEP');
}

function checkResult(row, { id, backend, lanes }, run) {
  if (row.parts !== (partCounts.get(id) ?? 1)) throw Error('Incomplete proof count for ' + id);
  if (row.type !== 'result' || row.run !== run || row.lanes !== lanes ||
      ('id' in row && row.id !== id) || ('backend' in row && row.backend !== backend))
    throw Error('Unexpected run or backend for ' + id);
  const gpu = backend === 'webgpu';
  const hardware = typeof row.adapter === 'string' && row.adapter.trim() &&
    !/swiftshader|llvmpipe|lavapipe|software/i.test(row.adapter);
  if (gpu ? !hardware : row.adapter !== undefined) throw Error('Unexpected adapter for ' + backend);
  for (const bytes of [row.upload, row.readback]) {
    if (!Number.isSafeInteger(bytes) || (gpu ? bytes <= 0 : bytes !== 0))
      throw Error('Invalid GPU transfers for ' + backend);
  }
  if (!Number.isSafeInteger(row.bytes) || row.bytes <= 0 || typeof row.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(row.sha256))
    throw Error('Invalid proof digest for ' + id);
  for (const key of ['vmMs', 'proveMs', 'verifyMs']) {
    if (!Number.isFinite(row[key]) || row[key] < 0) throw Error('Invalid timing for ' + key);
    row[key] = Number(row[key].toFixed(3));
  }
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
      const timeout = () => setTimeout(() => reject(Error('Timeout while ' + stage)), 900_000);
      timer = timeout();
      worker.onerror = event => reject(Error(event.message || 'Worker failed'));
      worker.onmessageerror = () => reject(Error('Invalid worker message'));
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') {
          clearTimeout(timer);
          timer = timeout();
          stage = data.stage + ' · part ' + (data.part ?? 1);
        }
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
  if (generated?.some(id => id.startsWith('bitwise-')) && !available.includes('bitwise'))
    throw Error('Missing bitwise template for generated programs');
  const selected = generated ?? selection('CASE', available);

  const cases = {};
  for (const id of selected) {
    let expected = generated ? undefined : cairoCase(id).expected;
    if (!generated && !expected) throw Error('Missing Rust reference for ' + id);
    const rows = [];
    for (const backend of backends) {
      const count = backend === 'simd' ? 1 : lanes;
      console.error(id, backend, count, 'lanes');
      const request = { id, backend, lanes: count, runs };
      const results = await page.evaluate(measure, request);
      if (!Array.isArray(results) || results.length !== runs) throw Error('Incomplete benchmark');
      for (const [i, row] of results.entries()) {
        checkResult(row, request, i + 1);
        if (!Number.isSafeInteger(row.steps) || row.steps <= 0 || (rows.length && row.steps !== rows[0].steps))
          throw Error('Invalid or inconsistent VM step count for ' + id);
        // Every repetition across all selected backends must match for this input.
        expected ??= { bytes: row.bytes, sha256: row.sha256 };
        if (row.bytes !== expected.bytes || row.sha256 !== expected.sha256)
          throw Error('Proof differs from the ' + (generated ? backends[0] + ' baseline' : 'Rust reference') + ' for ' + id);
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
