// Test the built page with deterministic worker replies. site-reference.mjs
// exercises real C execution, proving and verification on the same page.
import assert from 'node:assert/strict';
import { json } from 'node:stream/consumers';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

function reply({ data: { id, backend, lanes, runs } }) {
  if (id === 'all_opcode_components')
    return postMessage({ type: 'progress', stage: 'Waiting for cancellation', run: 1 });
  if (backend === 'webgpu') return postMessage({ type: 'error', message: 'Device lost' });
  for (let run = 1; run <= runs; run++) {
    postMessage({
      type: 'result', run, lanes, vmMs: 1.2345, proveMs: [1234, 12.125, 18.125][run - 1],
      verifyMs: 0.456, steps: 42, bytes: 128, sha256: 'a'.repeat(64), upload: 0, readback: 0,
    });
  }
  postMessage({ type: 'done' });
}

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
let server;
try {
  let url = process.env.SITE_URL;
  if (!url) {
    server = await preview({ root: 'packages/app', preview: { host: '127.0.0.1' } });
    url = server.resolvedUrls.local[0];
  }
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 8 });
    Object.defineProperty(navigator, 'gpu', { value: {
      requestAdapter: async () => ({ info: { isFallbackAdapter: false, vendor: 'test' } }),
    } });
    window.jobs = [];
    window.Worker = class extends Worker {
      postMessage(job) {
        this.record = { job, stopped: false };
        window.jobs.push(this.record);
        super.postMessage(job);
      }
      terminate() {
        this.record.stopped = true;
        super.terminate();
      }
    };
  });
  // Keep the worker's real isolation headers while replacing the benchmark.
  await page.route('**/bench/worker.js', async route => route.fulfill({
    response: await route.fetch(), body: 'self.onmessage = ' + reply.toString(),
  }));
  await page.goto(url);
  assert(await page.evaluate(() => crossOriginIsolated), 'Missing cross-origin isolation headers');
  await page.click('#about');
  assert(await page.isVisible('dialog[open]'));
  await page.keyboard.press('Escape');
  assert(await page.isHidden('dialog'));
  assert.equal(await page.inputValue('select#lanes'), '8');
  await page.selectOption('#program', '*');
  await page.selectOption('select#lanes', '4');
  await page.click('#start');
  await page.getByText(/Waiting for cancellation/).waitFor();
  assert(await page.isDisabled('#program'));
  await page.click('#start');
  await page.waitForSelector('#live', { state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.jobs.map(j => j.stopped)), [true]);

  await page.selectOption('#program', 'bitwise');
  await page.click('#start');
  await page.getByText(/Device lost/).waitFor();
  const queue = ['simd', 'parallel', 'webgpu'].map(backend => ({
    id: 'bitwise', backend, lanes: backend === 'simd' ? 1 : 4, runs: 3,
  }));
  // A failed GPU request must not quietly enqueue another CPU measurement.
  assert.deepEqual(await page.evaluate(() => window.jobs.slice(1)), queue.map(job => ({ job, stopped: true })));
  assert.equal(await page.locator('#times tr').count(), 2);
  assert.deepEqual(await page.locator('#times tr:first-child .numbers').allTextContents(),
    ['1.23 ms', '15.1 ms', '0.46 ms']);
  await page.click('#cold');
  assert.equal(await page.locator('#times tr:first-child td:nth-child(3)').textContent(), '1.23 s');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const pending = page.waitForEvent('download');
  await page.click('#export');
  const report = await json(await (await pending).createReadStream());
  assert.deepEqual(report.queue, queue);
  assert.deepEqual(report.failures, [{ id: 'bitwise', backend: 'webgpu', message: 'Device lost' }]);
  assert.deepEqual(report.samples.map(s => s.proveMs), [1234, 12.125, 18.125, 1234, 12.125, 18.125]);
  assert(!report.samples.some(s => s.backend === 'webgpu'));

  await page.uncheck('input[value="webgpu"]');
  await page.uncheck('input[value="parallel"]');
  assert(await page.isDisabled('select#lanes'));
  await page.selectOption('#runs', '1');
  await page.click('#start');
  await page.waitForSelector('#live', { state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.jobs.at(-1)), {
    job: { id: 'bitwise', backend: 'simd', lanes: 1, runs: 1 }, stopped: true,
  });
  assert.equal(await page.textContent('#failures'), '');
  assert(await page.isDisabled('#warm'));
  assert.equal(await page.locator('#times tr').count(), 1);
  assert.deepEqual(errors, []);
  console.log('PASS browser benchmark controls, cancellation, failure recovery and JSON export');
} finally {
  server?.httpServer.close();
  await browser.close();
}
