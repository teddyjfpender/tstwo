import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
const hardware = process.env.HARDWARE === '1';
const software = process.env.SOFTWARE === '1';
if (hardware && software) throw Error('HARDWARE=1 and SOFTWARE=1 cannot be combined');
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
    if (path === '/baseline.wasm' && process.env.BASELINE_WASM)
      return route.fulfill({ contentType: 'application/wasm', body: readFileSync(process.env.BASELINE_WASM) });
    if (path !== '/device.js' && path !== '/stwo.wasm') return route.abort();
    return route.fulfill({ contentType: path.endsWith('js') ? 'text/javascript' : 'application/wasm',
      body: readFileSync('kernels/target' + path) });
  });
  await page.goto('http://localhost/');
  const log = Number(process.env.LOG ?? 14), runs = Number(process.env.RUNS ?? 9);
  if (!Number.isInteger(log) || log < 13 || log > 19 || !Number.isInteger(runs) || runs < 1)
    throw Error('expected LOG in [13,19] and positive RUNS');
  const result = await page.evaluate(params => new Promise((resolve, reject) => {
    const worker = new Worker('/device.js', {type:'module'});
    worker.onmessage = ({data}) => data.error ? reject(Error(data.error)) : resolve(data);
    worker.onerror = e => reject(Error(e.message));
    worker.postMessage(params);
  }), {log, runs, lowMemory: process.env.LOW_MEMORY === '1'});
  const { adapter, fallback, baselineSelection, times } = result;
  const paired = !!process.env.BASELINE_WASM;
  if (times.simd.length !== runs || times.webgpu.length !== runs ||
      times.baseline.length !== (paired ? runs : 0)) throw Error('incomplete device measurements');
  if (paired && !isDeepStrictEqual(baselineSelection, { adapter, fallback }))
    throw Error('baseline and current provers selected different WebGPU adapters');
  const emulated = /swiftshader|llvmpipe|lavapipe|software/i.test(JSON.stringify(adapter));
  if (hardware && (fallback !== false || emulated)) throw Error('expected a non-fallback hardware adapter');
  if (software && fallback !== true && !emulated) throw Error('expected a software adapter');
  function median(samples) {
    if (!samples.length) return undefined;
    const sorted = [...samples].sort((x, y) => x - y);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
  }
  const baselineMs = median(times.baseline), simdMs = median(times.simd), gpuMs = median(times.webgpu);
  console.log(JSON.stringify({ software, chromium: browser.version(), ...result, baselineMs, simdMs, gpuMs,
    readBytesPerProof: result.stats.readBytes / (runs + 2), speedup: simdMs / gpuMs,
    baselineSpeedup: paired ? baselineMs / gpuMs : undefined }));
} finally { await browser.close(); }
