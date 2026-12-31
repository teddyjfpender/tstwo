// Exercise the shipped modules inside a real dedicated worker with no Node globals.
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

const fixtures = 'packages/cairo/vectors/';
const cases = JSON.parse(brotliDecompressSync(readFileSync(fixtures + 'executions.json.br')));
const fixture = process.env.CASE ?? 'bitwise';
const expected = JSON.parse(readFileSync(fixtures + 'proofs.json'))[fixture];
const program = cases.find(c => c.name === fixture).program;
const lanes = Number(process.env.LANES ?? 1);
const runs = Number(process.env.RUNS ?? 2);
const hardware = process.env.HARDWARE === '1';
if (hardware && (process.env.GPU !== '1' || process.env.SOFTWARE === '1'))
  throw Error('HARDWARE=1 requires GPU=1 without SOFTWARE=1');
if (!Number.isSafeInteger(runs) || runs < 1 || ![1,2,4,8].includes(lanes)) throw Error('invalid runs or lanes');
const build = process.env.BROWSER_BUILD ?? 'kernels/target/browser';
const worker = `
import { createCairoProver, enableProverKernels, enableParallelKernels, checkCairoExecution } from './browser.js';
onmessage = async ({ data }) => {
  try {
    if (!data.gpu) Object.defineProperty(navigator, "gpu", { value: undefined });
    // Capture the adapter actually selected by createProver, outside proof timing.
    let adapter;
    if (data.gpu && navigator.gpu) {
      const gpu = navigator.gpu, request = gpu.requestAdapter.bind(gpu);
      gpu.requestAdapter = async options => {
        const selected = await request(options);
        const info = selected?.info;
        if (info) adapter = { vendor: info.vendor, architecture: info.architecture,
          description: info.description, fallback: info.isFallbackAdapter ?? selected.isFallbackAdapter };
        return selected;
      };
    }
    const bytes = new Uint8Array(await (await fetch('/stwo.wasm')).arrayBuffer());
    if (data.lanes > 1) await enableParallelKernels(bytes, '/lane.js', data.lanes);
    else enableProverKernels(bytes);
    console.log('kernels ready');
    const prover = await createCairoProver(false, { threshold: data.threshold, required: data.gpu });
    if (data.hardware && (!adapter || adapter.fallback !== false ||
        /swiftshader|llvmpipe|software/i.test(JSON.stringify(adapter))))
      throw Error('expected a non-fallback hardware adapter');
    const program = new TextEncoder().encode(JSON.stringify(data.program));
    for (let i = 0; i < data.runs; i++) {
      const stages = [];
      const start = performance.now();
      let previous = start;
      const { bincode, json } = await prover.prove(program, {
        progress(stage) {
          const now = performance.now();
          stages.push([stage, now - previous]);
          previous = now;
          if (data.trace) console.log(stage, Math.round(now - start), JSON.stringify(prover.stats.readByStage));
        },
      });
      const end = performance.now(), ms = end - start;
      stages.push(['finish', end - previous]);
      checkCairoExecution(program, json, { powBits: 8, queries: 18, pedersen: false });
      const digest = await crypto.subtle.digest('SHA-256', bincode);
      const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
      if (i + 1 === data.runs) prover.close();
      postMessage({ ms, stages, cold: i === 0, sha256, adapter, bytes: bincode.length, stats: prover.stats, coverage: globalThis.__coverage__ });
    }
  } catch (e) { postMessage({ error: String(e) + ' ' + e.stack }); }
};`;
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, args: process.env.SOFTWARE === '1' ? ['--enable-unsafe-webgpu','--enable-features=Vulkan','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-vulkan-surface'] : [] });
try {
  const page = await browser.newPage();
  page.on("console", msg => console.log(msg.text()));
  page.on("pageerror", console.error);
  const routes = {
    '/worker.js': ['text/javascript', worker],
    '/browser.js': ['text/javascript', readFileSync(process.env.COVERAGE_FILE ? 'coverage/cairo.js' : build + '/cairo/browser.js')],
    '/stwo.wasm': ['application/wasm', readFileSync(lanes > 1 ? 'kernels/target/threads.wasm' : 'kernels/target/stwo.wasm')],
  };
  if (lanes > 1) routes['/lane.js'] = ['text/javascript', readFileSync(build + '/core/src/stark/lane-worker.js')];
  await page.route('**/*', route => {
    const [contentType, body] = routes[new URL(route.request().url()).pathname] ?? ['text/html', '<body></body>'];
    return route.fulfill({ contentType, body, headers: {
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
    } });
  });
  await page.goto('http://localhost/');
  const gpu = process.env.GPU === '1';
  const results = await page.evaluate(data => new Promise((resolve, reject) => {
    const worker = new Worker('/worker.js', { type: 'module' }), results = [];
    setTimeout(() => { worker.terminate(); reject(Error("Cairo worker timed out")); }, 900000);
    worker.onmessageerror = () => reject(Error("worker message failed"));
    worker.onerror = e => reject(Error(e.message));
    worker.onmessage = ({ data: value }) => {
      if (value.error) return reject(Error(value.error));
      results.push(value);
      if (results.length === data.runs) { worker.terminate(); resolve(results); }
    };
    worker.postMessage(data);
  }), { program, gpu, hardware, lanes, trace: process.env.TRACE === '1', threshold: gpu ? 65536 : Number.MAX_SAFE_INTEGER, runs });
  let previousRead = 0;
  for (const result of results) {
    if (result.coverage) writeFileSync(process.env.COVERAGE_FILE, JSON.stringify(result.coverage));
    delete result.coverage;
    const readback = result.stats.readBytes - previousRead;
    console.log(JSON.stringify({ fixture, lanes, chromium: browser.version(), readback, ...result }));
    if (result.bytes !== expected.bytes || result.sha256 !== expected.sha256) throw Error('Rust proof mismatch');
    if (gpu && (!result.stats.trees || result.stats.failures)) throw Error('GPU missing or failed');
    if (gpu && fixture === 'all_opcode_components' && !process.env.BROWSER_BUILD) {
      const {readByStage,readBytes,transforms,air,quotient,fold,scan} = result.stats;
      if (![transforms,air,quotient,fold,scan].every(n => n > 0)) throw Error('missing GPU pass');
      if (readByStage.reduce((a,b) => a+b,0) !== readBytes || readByStage[2] || readByStage[5] ||
          readback > 16 * 1048576) throw Error('GPU transfer budget exceeded');
    }
    previousRead = result.stats.readBytes;
  }
} finally { await browser.close(); }
