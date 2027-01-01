// Test the built page with deterministic worker replies. site-reference.mjs
// exercises real C execution, proving and verification on the same page.
import assert from 'node:assert/strict';
import { json } from 'node:stream/consumers';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

async function reply({ data: { id, backend, lanes, runs } }) {
  if (id === 'all_opcode_components') {
    postMessage({ type: 'progress', stage: 'trace committed', run: 1 });
    return postMessage({ type: 'progress', stage: 'Waiting for cancellation', run: 1 });
  }
  if (backend === 'webgpu') return postMessage({ type: 'error', message: 'Device lost' });
  const pause = () => new Promise(resolve => { self.onmessage = resolve; });
  const words = id.startsWith('bitwise-linear-') ? Number(id.split('-').at(-1)) : 0;
  const parts = id === 'book-fib-262144' ? 2 : 1;
  if (parts > 1) {
    postMessage({ type: 'progress', stage: 'witness', run: 1, part: 2 });
    await pause();
  }
  const mismatch = id === 'bitwise-iterations-1' && backend === 'simd';
  if (words === 64 || (id === 'bitwise-iterations-2' && backend === 'simd')) {
    postMessage({ type: 'progress', stage: 'Running Cairo VM', run: 1 });
    await pause();
  }
  for (let run = 1; run <= runs; run++) {
    postMessage({
      type: 'result', run, lanes, parts, vmMs: 1.2345, proveMs: words || [888, 14.125, 16.125, 15, 15.25][run - 1],
      verifyMs: 0.456, steps: words ? 673 + (words - 52) / 2 : 42, bytes: 128,
      sha256: (mismatch ? 'b' : 'a').repeat(64), upload: 0, readback: 0,
    });
    // Keep the worker alive after the first two results so a slow CI
    // host cannot hide a UI that waits for all proofs before rendering.
    if ((id === 'bitwise' && backend === 'parallel' && run <= 2) || words === 64 || words === 256) await pause();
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
    const controls = ['#start', '.tabs', '#chart-area', '#older', '#newer'];
    if (document.querySelector('.scale-plot')) controls.push('.scale-plot svg', '.scale-legend');
    const clipped = controls.filter(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return !rect.width || !rect.height || rect.left < 0 || rect.top < 0 ||
        rect.bottom > innerHeight + 1 || rect.right > innerWidth + 1;
    });
    const last = document.querySelector('#times tr:last-child')?.getBoundingClientRect();
    const table = document.querySelector('#table-area').getBoundingClientRect();
    if (last && last.bottom > table.bottom + 1) clipped.push('last history row');
    if (document.querySelector('#position').textContent.includes('NaN')) clipped.push('invalid pagination');
    const svg = document.querySelector('.scale-plot svg')?.getBoundingClientRect();
    for (const axis of document.querySelectorAll('.scale-x-title, .scale-y-title')) {
      const rect = axis.getBoundingClientRect();
      if (rect.top < svg.top - 1 || rect.bottom > svg.bottom + 1 || rect.left < svg.left - 1 ||
          rect.right > svg.right + 1) clipped.push(axis.textContent);
    }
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
  const marks = page.locator('#chart-area .scale-plot g[role="button"]');
  const point = key => page.locator(`#chart-area .scale-plot g[role="button"][data-key="${key}"]`);
  async function visibleAxes() {
    for (const axis of ['x', 'y']) {
      const title = page.locator(`#chart-area .scale-${axis}-title`);
      await title.waitFor();
      assert.match(await title.textContent(), /\S/);
    }
  }
  assert.equal(await page.getAttribute('#scaling', 'aria-pressed'), 'true');
  assert.equal(await page.inputValue('#program'), 'fib');
  const programs = await page.locator('#program option').evaluateAll(options => options.map(o => o.value));
  for (const id of ['fib', 'sha2', 'sha2-chain', 'sha3', 'sha3-chain', 'blake', 'blake-chain', 'mat-mul', 'ec'])
    assert(programs.includes(id), 'Missing scaling program ' + id);
  assert.equal(await page.locator('.tabs button').count(), 2);
  assert.equal(await page.locator('#published, #book-match, #system-a, #system-b, #book-options').count(), 0);
  assert.doesNotMatch(await page.locator('body').textContent(), /Stwo book|RISC Zero|SP1|Jolt/i);
  assert.equal(await marks.count(), 0);
  assert.equal(await page.locator('#times tr').count(), 0);
  assert.equal(await page.textContent('#count'), '0');
  assert(await page.isDisabled('#export'));
  assert.equal(await page.getAttribute('.scale-plot', 'data-y-scale'), 'linear');
  await visibleAxes();
  assert.match(await page.textContent('.scale-x-title'), /Fibonacci iterations/);
  assert.match(await page.textContent('.scale-y-title'), /Proving time \(ms\)/);
  assert.equal(await page.inputValue('#from-size'), '32768');
  assert.equal(await page.inputValue('#to-size'), '4194304');
  assert.match(await page.textContent('#estimate'), /390 proofs/);
  await page.click('#preset');
  assert.equal(await page.inputValue('#to-size'), '131072');
  assert.equal(new URL(page.url()).searchParams.get('max'), '131072');
  await page.click('#preset');
  assert.equal(await page.inputValue('#to-size'), '4194304');
  assert.deepEqual(await page.evaluate(() => window.jobs), []);
  await fits(page, 320, 568);
  await fits(page, 1280, 720);
  await page.click('#scaling');
  await fits(page, 390, 844);
  await fits(page, 1280, 720);
  await page.click('#compare');
  await page.click('#about');
  assert(await page.isVisible('dialog[open]'));
  await page.keyboard.press('Escape');
  assert(await page.isHidden('dialog[open]'));
  assert.equal(await page.inputValue('select#lanes'), '8');
  await page.selectOption('#program', '*');
  await page.click('#start');
  await page.getByText(/Waiting for cancellation/).waitFor();
  assert(await page.locator('#bar').evaluate(bar => bar.value > 0 && bar.value < bar.max));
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
  assert.equal(await page.innerText('#verified'), '1 verified');
  assert.equal(await chart.textContent(), '888.0 ms');
  assert(await page.isVisible('#failures'));
  assert.equal(await page.evaluate(() => window.jobs.at(-1).stopped), false);
  await page.evaluate(() => window.advance());
  await page.waitForSelector('#times tr[data-run="2"][data-backend="parallel"]');
  assert.equal(await rows.count(), 2);
  assert.equal(await page.innerText('#verified'), '2 verified');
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

  await page.click('#scaling');
  assert.equal(await page.inputValue('#program'), 'fib');
  await page.selectOption('#program', 'linear');
  assert.equal(await marks.count(), 0);
  assert.match(await page.innerText('#origin'), /This device/);
  const linearLabel = await page.getAttribute('#chart-area', 'aria-label');
  await page.selectOption('#program', 'words');
  assert.notEqual(await page.getAttribute('#chart-area', 'aria-label'), linearLabel);
  await page.selectOption('#program', 'linear');
  await page.click('#log-scale');
  assert.equal(await page.getAttribute('.scale-plot', 'data-y-scale'), 'log');
  await page.click('#log-scale');
  assert.equal(await page.getAttribute('.scale-plot', 'data-y-scale'), 'linear');
  await fits(page, 320, 568);
  await fits(page, 1280, 720);
  await page.selectOption('#runs', '1');
  await page.click('#start');
  await page.waitForFunction(() => window.jobs.at(-1).job.id === 'bitwise-linear-64');
  assert.equal(await marks.count(), 0, 'Reference points leaked into local results');
  assert.equal(await rows.count(), 0);
  await page.evaluate(() => window.advance());
  const first = point('64-simd');
  await first.waitFor();
  assert.equal(await marks.count(), 1);
  assert.equal(await rows.count(), 1);
  assert.equal(await page.evaluate(() => window.jobs.at(-1).stopped), false);
  for (const [metric, value] of [
    ['verifyMs', '0.456 ms'], ['vmMs', '1.2345 ms'], ['bytes', '128 B'], ['steps', '679'],
    ['throughput', '10,609.375 steps/s'], ['proveMs', '64 ms'],
  ]) {
    await page.selectOption('#metric', metric);
    assert((await first.getAttribute('aria-label')).includes(value), 'Wrong chart value for ' + metric);
  }
  await page.evaluate(() => window.advance());
  await point('256-simd').waitFor();
  assert.equal(await marks.count(), 2);
  assert.equal(await page.textContent('#count'), '2');
  assert.match(await first.getAttribute('aria-label'), /64 words/);
  assert.match(await point('256-simd').getAttribute('aria-label'), /256 ms/);
  await first.press('Enter');
  await details.waitFor();
  assert.match(await details.innerText(), /Replay verified/i);
  assert.doesNotMatch(await details.innerText(), /Rust match/i);
  await page.keyboard.press('Escape');
  await fits(page, 640, 360);
  await fits(page, 844, 390);
  await fits(page, 390, 844);
  await fits(page, 1280, 720);
  await page.evaluate(() => window.advance());
  await page.waitForSelector('#program:enabled');
  assert.equal(await marks.count(), 7);
  await point('32768-simd').waitFor();

  // Single-lane SIMD returns a different digest from parallel SIMD at the
  // first size. The rejected proof must never enter the chart or history.
  await page.selectOption('#program', 'iterations');
  await page.check('input[value="parallel"]');
  await page.click('#start');
  await page.waitForSelector('#failures');
  assert.match(await page.innerText('#failures'), /Proof differs across backends/);
  await point('2-parallel').waitFor();
  assert.equal(await page.textContent('#count'), '2');
  assert.equal(await marks.count(), 2);
  await point('1-parallel').waitFor();
  assert.equal(await point('1-simd').count(), 0);
  if (await page.isDisabled('#program')) await page.click('#start');
  await page.click('#compare');
  assert.equal(await page.locator('#chart-area .scale-plot').count(), 0);
  assert(!new URL(page.url()).searchParams.has('sweep'));
  await page.click('#scaling');
  await page.selectOption('#metric', 'throughput');
  await page.click('#log-scale');
  await page.click('#cold');
  const shared = new URL(page.url());
  assert.deepEqual(Object.fromEntries(shared.searchParams), {
    sweep: 'iterations', metric: 'throughput', log: '1', phase: 'cold',
  });
  await page.reload();
  assert.equal(await page.inputValue('#program'), 'iterations');
  assert.equal(await page.inputValue('#metric'), 'throughput');
  assert.equal(await page.getAttribute('#cold', 'aria-pressed'), 'true');
  assert.equal(await page.getAttribute('.scale-plot', 'data-y-scale'), 'log');
  assert.match(await page.innerText('#origin'), /This device/);
  assert.equal(await marks.count(), 0);
  assert.equal(await rows.count(), 0);

  // A bookmark to the old report keeps its workload. It cannot show imported results.
  await page.goto(new URL('?sweep=sha3-chain&source=book&systems=sp1,r0&metric=peakGiB', url).href);
  assert.equal(await page.inputValue('#program'), 'sha3-chain');
  assert.equal(await page.inputValue('#metric'), 'proveMs');
  assert.equal(await page.inputValue('#from-size'), '8');
  assert.equal(await page.inputValue('#to-size'), '32768');
  assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { sweep: 'sha3-chain' });
  assert.equal(await marks.count(), 0);
  await page.selectOption('#program', 'fib');
  await page.selectOption('#from-size', '262144');
  await page.selectOption('#to-size', '262144');
  await page.reload();
  await page.waitForSelector('input[value="webgpu"]:enabled');
  assert.equal(await page.inputValue('#from-size'), '262144');
  assert.equal(await page.inputValue('#to-size'), '262144');
  await page.uncheck('input[value="parallel"]');
  await page.uncheck('input[value="webgpu"]');
  await page.selectOption('#runs', '1');
  assert.match(await page.textContent('#estimate'), /2 proofs/);
  await page.click('#start');
  await page.getByText('Part 2/2').waitFor();
  assert.equal(await page.textContent('#progress'), '2/2');
  assert.equal(await marks.count(), 0, 'A partial run became a data point');
  await fits(page, 320, 568);
  await fits(page, 1280, 720);
  await page.evaluate(() => window.advance());
  await page.waitForSelector('#program:enabled');
  assert.equal(await marks.count(), 1);
  const single = point('262144-simd');
  assert.doesNotMatch(await single.getAttribute('transform'), /NaN|Infinity/);
  assert.match(await page.textContent('#parts'), /2 proofs/);
  await single.press('Enter');
  await details.waitFor();
  assert.match(await details.innerText(), /Verified proofs/);
  await page.keyboard.press('Escape');
  const saved = page.waitForEvent('download');
  await page.click('#export');
  const local = await json(await (await saved).createReadStream());
  assert.deepEqual(local.sweep.sizes, [262144]);
  assert.equal(local.samples.length, 1);
  assert.equal(local.samples[0].parts, 2);
  await page.selectOption('#program', 'mat-mul');
  assert.equal(await marks.count(), 0);
  assert.equal(await rows.count(), 0);
  assert(await page.isDisabled('#export'));
  await page.selectOption('#program', 'fib');
  assert.equal(await marks.count(), 1, 'The completed local run should still be available');
  await page.reload();
  assert.equal(await marks.count(), 0);
  assert.equal(await rows.count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS local-only results, input ranges, multipart progress, responsive controls, checks, cancellation and export');
} finally {
  server?.httpServer.close();
  await browser.close();
}
