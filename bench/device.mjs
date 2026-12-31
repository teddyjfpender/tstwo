import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const software = process.env.SOFTWARE === '1';
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH,
  args: software ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader', '--disable-vulkan-surface'] : [],
});
try {
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
    if (path !== '/device.js' && path !== '/stwo.wasm') return route.abort();
    return route.fulfill({ contentType: path.endsWith('js') ? 'text/javascript' : 'application/wasm',
      body: readFileSync('kernels/target' + path) });
  });
  await page.goto('http://localhost/');
  const log = Number(process.env.LOG ?? 14), runs = Number(process.env.RUNS ?? 9);
  if (!Number.isInteger(log) || log < 13 || log > 19 || !Number.isInteger(runs) || runs < 1)
    throw Error('expected LOG in [13,19] and positive RUNS');
  const result = await page.evaluate(async params => {
    const info = (await navigator.gpu.requestAdapter({ powerPreference:'high-performance' }))?.info;
    const adapter = [info?.vendor, info?.architecture, info?.description];
    return new Promise((resolve, reject) => {
      const worker = new Worker('/device.js', {type:'module'});
      worker.onmessage = ({data}) => data.error ? reject(Error(data.error)) : resolve({ adapter, ...data });
      worker.onerror = e => reject(Error(e.message));
      worker.postMessage(params);
    });
  }, {log, runs, lowMemory: process.env.LOW_MEMORY === '1'});
  function median(samples) {
    if (!samples.length) return undefined;
    const sorted = [...samples].sort((x, y) => x - y);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
  }
  const baselineMs = median(result.times.baseline);
  console.log(JSON.stringify({ software, ...result, baselineMs, simdMs: median(result.times.simd), gpuMs: median(result.times.webgpu),
    readBytesPerProof: result.stats.readBytes / (runs + 2), speedup: median(result.times.simd)/median(result.times.webgpu) }));
} finally { await browser.close(); }
