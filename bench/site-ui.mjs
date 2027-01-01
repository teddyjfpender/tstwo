// Test the built page with deterministic worker replies. site-reference.mjs
// exercises real C execution, proving and verification on the same page.
import assert from 'node:assert/strict';
import { json } from 'node:stream/consumers';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

async function reply({ data: { id, backend, lanes, runs } }) {
  if (id === 'all_opcode_components')
    return postMessage({ type: 'progress', stage: 'Waiting for cancellation', run: 1 });
  if (backend === 'webgpu') return postMessage({ type: 'error', message: 'Device lost' });
  for (let run = 1; run <= runs; run++) {
    postMessage({
      type: 'result', run, lanes, vmMs: 1.2345, proveMs: [888, 14.125, 16.125, 15, 15.25][run - 1],
      verifyMs: 0.456, steps: 42, bytes: 128, sha256: 'a'.repeat(64), upload: 0, readback: 0,
    });
    // Pause after each of the first two proofs. The UI must update while
    // the worker is still alive, regardless of the speed of the CI host.
    if (backend === 'parallel' && run <= 2)
      await new Promise(resolve => { self.onmessage = resolve; });
  }
  postMessage({ type: 'done' });
}

async function fits(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => document.fonts.ready);
  // Wait for resize observers to recalculate the history page size.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const bounds = await page.evaluate(() => {
    const { scrollWidth, scrollHeight } = document.documentElement;
    const clipped = ['#start', '#chart-area', '#older', '#newer'].filter(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return !rect.width || !rect.height || rect.left < 0 || rect.top < 0 ||
        rect.bottom > innerHeight + 1 || rect.right > innerWidth + 1;
    });
    const last = document.querySelector('#times tr:last-child')?.getBoundingClientRect();
    const table = document.querySelector('#table-area').getBoundingClientRect();
    if (last && last.bottom > table.bottom + 1) clipped.push('last history row');
    return { scrollWidth, scrollHeight, clipped };
  });
  assert(bounds.scrollWidth <= width && bounds.scrollHeight <= height + 1 && !bounds.clipped.length,
    'Dashboard exceeded ' + width + 'x' + height + ' ' + JSON.stringify(bounds));
}

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
let server;
try {
  let url = process.env.SITE_URL;
  if (!url) {
    server = await preview({ root: 'packages/app', preview: { host: '127.0.0.1' } });
    url = server.resolvedUrls.local[0];
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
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
        window.advance = () => super.postMessage('continue');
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
  await fits(page, 1280, 720);
  await page.click('#about');
  assert(await page.isVisible('dialog[open]'));
  await page.keyboard.press('Escape');
  assert(await page.isHidden('dialog[open]'));
  assert.equal(await page.inputValue('select#lanes'), '8');
  await page.selectOption('#program', '*');
  await page.click('#start');
  await page.getByText(/Waiting for cancellation/).waitFor();
  assert(await page.isDisabled('#program'));
  await page.click('#start');
  assert.deepEqual(await page.evaluate(() => window.jobs.map(j => j.stopped)), [true]);

  await fits(page, 390, 844);
  await page.click('#settings-toggle');
  await page.selectOption('#program', 'bitwise');
  await page.selectOption('select#lanes', '4');
  await page.selectOption('#runs', '5');
  await page.click('#settings-apply');
  assert(await page.isHidden('#settings'));
  await page.click('#start');
  const rows = page.locator('#times tr[data-run]');
  const latest = rows.first();
  const chart = page.locator('#chart-area [data-backend="parallel"] b');
  await page.waitForSelector('#times tr[data-run="1"][data-backend="parallel"]');
  assert.equal(await rows.count(), 1);
  assert.match(await latest.innerText(), /888\.0 ms/);
  assert.equal(await chart.textContent(), '888.0 ms');
  assert(await page.isVisible('#failures'));
  assert.equal(await page.evaluate(() => window.jobs.at(-1).stopped), false);
  await page.evaluate(() => window.advance());
  await page.waitForSelector('#times tr[data-run="2"][data-backend="parallel"]');
  assert.equal(await rows.count(), 2);
  assert.equal(await latest.getAttribute('data-run'), '2');
  assert.equal(await chart.textContent(), '14.1 ms');
  await fits(page, 360, 640);
  await latest.click();
  const details = page.locator('dialog.proof-dialog[open]');
  await details.waitFor();
  const inspected = await details.innerText();
  assert.match(inspected, /14\.125 ms/);
  assert.equal(await details.locator('.proof-stack > span').count(), 3);
  await page.evaluate(() => window.advance());
  await page.waitForFunction(() => window.jobs.length >= 4 && window.jobs.every(j => j.stopped));
  assert.equal(await details.innerText(), inspected, 'New results changed the proof being inspected');
  await page.keyboard.press('Escape');
  await page.click('#failures');
  assert.match(await page.locator('#errors').innerText(), /Device lost/);
  await page.keyboard.press('Escape');
  const queue = ['webgpu', 'parallel', 'simd'].map(backend => ({
    id: 'bitwise', backend, lanes: backend === 'simd' ? 1 : 4, runs: 5,
  }));
  // A failed GPU request must not quietly enqueue another CPU measurement.
  assert.deepEqual(await page.evaluate(() => window.jobs.slice(1)), queue.map(job => ({ job, stopped: true })));
  await fits(page, 360, 640);
  assert.equal(await page.textContent('#count'), '10');
  assert.equal(await latest.getAttribute('data-backend'), 'simd');
  assert.equal(await latest.getAttribute('data-run'), '5');
  const newest = await latest.innerText();
  await page.click('#older');
  assert.notEqual(await latest.innerText(), newest);
  await page.click('#newer');
  assert.equal(await latest.innerText(), newest);
  for (const [mode, expected] of [['cold', '888.0 ms'], ['warm', '15.1 ms'], ['latest', '15.3 ms']]) {
    await page.click('#' + mode);
    assert.equal(await page.getAttribute('#' + mode, 'aria-pressed'), 'true');
    assert.equal(await chart.textContent(), expected);
  }
  const pending = page.waitForEvent('download');
  await page.click('#export');
  const report = await json(await (await pending).createReadStream());
  assert.deepEqual(report.queue, queue);
  assert.deepEqual(report.failures, [{ id: 'bitwise', backend: 'webgpu', message: 'Device lost' }]);
  const times = [888, 14.125, 16.125, 15, 15.25];
  assert.deepEqual(report.samples.map(s => s.proveMs), [...times, ...times]);
  assert(!report.samples.some(s => s.backend === 'webgpu'));

  await fits(page, 1280, 720);
  await page.uncheck('input[value="webgpu"]');
  await page.uncheck('input[value="parallel"]');
  assert(await page.isDisabled('select#lanes'));
  await page.selectOption('#runs', '1');
  await page.click('#start');
  await page.waitForFunction(() => window.jobs.length >= 5 && window.jobs.at(-1).stopped);
  assert.deepEqual(await page.evaluate(() => window.jobs.at(-1)), {
    job: { id: 'bitwise', backend: 'simd', lanes: 1, runs: 1 }, stopped: true,
  });
  assert(await page.isHidden('#failures'));
  assert(await page.isDisabled('#warm'));
  assert.equal(await rows.count(), 1);
  assert.deepEqual(errors, []);
  console.log('PASS responsive benchmark controls, live proofs, pagination, cancellation and JSON export');
} finally {
  server?.httpServer.close();
  await browser.close();
}
