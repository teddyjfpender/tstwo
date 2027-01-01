import { brotliDecompressSync } from 'node:zlib';
import { createInstrumenter } from 'istanbul-lib-instrument';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';

const instrumenter = createInstrumenter({ esModules: true, parserPlugins: ['typescript', 'importAttributes'] });
const inventory = {};
for (const dir of ['coverage/subject', 'coverage/runs']) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'packages'],
  { encoding: 'utf8' }).split('\n');
for (const path of files) {
  if (!/^packages\/(core\/(index|src\/.+)|app\/index|cairo\/[^/]+)\.ts$/.test(path) ||
      /(\.test|\/bench|\/golden)\.ts$/.test(path)) continue;
  const out = 'coverage/subject/' + path;
  mkdirSync(dirname(out), {recursive:true});
  writeFileSync(out, instrumenter.instrumentSync(readFileSync(path, 'utf8'), path));
  inventory[path] = instrumenter.lastFileCoverage();
}
writeFileSync('coverage/inventory.json', JSON.stringify(inventory));
const plugin = {
  name: 'instrument',
  setup(b) {
    b.onLoad({filter: /cairo\/components\.ts$/}, () => b.initialOptions.platform === "browser" ? {
      contents: brotliDecompressSync(readFileSync("packages/cairo/protocol/components.br")).toString(), loader: "json",
    } : undefined);
    b.onLoad({filter: /\.ts$/}, ({path}) => {
      const name = relative(process.cwd(), path);
      if (inventory[name]) return { contents: readFileSync('coverage/subject/' + name, 'utf8'), loader: 'ts' };
    });
  },
};
await build({ entryPoints:['bench/smoke.ts'], bundle:true, plugins:[plugin], outfile:'coverage/smoke.js' });
await build({ entryPoints:['packages/cairo/browser.ts'], bundle:true, platform:'browser', format:'esm', plugins:[plugin], outfile:'coverage/cairo.js' });
for (const [entry, file] of [
  ['packages/cairo/standalone.ts', 'packages/cairo/target/coverage.mjs'],
  ['bench/assurance/failures.mjs', 'coverage/failures.mjs'],
]) await build({
  entryPoints:[entry], bundle:true, plugins:[plugin], platform:'node',
  format:'esm', outfile:file,
  // Keep the last complete snapshot if a worker is terminated during a write.
  banner:{ js: `
    import { threadId as tid, parentPort as port } from 'node:worker_threads';
    import { writeFileSync as save, renameSync as publish } from 'node:fs';
    const snapshot = 'coverage/runs/' + process.env.COVERAGE_JOB + '-' + tid + '.json';
    const flush = () => {
      save(snapshot + '.tmp', JSON.stringify(globalThis.__coverage__));
      publish(snapshot + '.tmp', snapshot);
    };
    if (!port && process.env.COVERAGE_JOB === "usage") process.on('exit', flush);` },
  footer:{ js: 'if (port) port.on("message", flush); else flush();' },
});
