import { chromium, webkit, firefox } from 'playwright-core';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
const dir = 'test-equivalence/stark/vectors/';
const vectors = Object.fromEntries(readdirSync(dir).filter(n => n.endsWith('.bin') || n.endsWith('.claims'))
  .map(n => [n.endsWith('.bin') ? n.slice(0,-4) : n, readFileSync(dir+n).toString('base64')]));
const engine = process.env.ENGINE ?? 'chromium';
const software = process.env.SOFTWARE === '1';
const browser = await ({ chromium, webkit, firefox })[engine].launch({
  executablePath: process.env.BROWSER_PATH,
  args: software ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader', '--disable-vulkan-surface'] : [],
});
try {
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
  await page.goto('http://localhost/');
  await page.addScriptTag({ path: process.env.COVERAGE_FILE ? "coverage/smoke.js" : "kernels/target/smoke.js" });
  const required = process.env.CPU_ONLY !== '1';
  if (!required) await page.evaluate(() => Object.defineProperty(navigator, 'gpu', { value: undefined }));
  const result = await page.evaluate(([v, gpu, low]) => suite.smoke(v, gpu, low), [vectors, required, process.env.LOW_MEMORY === '1']);
  if (process.env.COVERAGE_FILE) writeFileSync(process.env.COVERAGE_FILE, await page.evaluate(() => JSON.stringify(globalThis.__coverage__)));
  console.log(JSON.stringify({ engine, software, ...result }));
} finally { await browser.close(); }
