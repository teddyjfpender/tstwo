import { createHash } from 'node:crypto';
import { copyFileSync, writeFileSync } from 'node:fs';
import { frontierBytes, preprocess } from '../packages/cairo/public';
import { cairoCase, suite } from './cairo-cases.mjs';

const target = 'kernels/target';
const vendor = 'packages/app/vendor/cairo-vm-c';
const out = 'packages/app/target/static/bench';

/** Only offer programs with an independent Rust proof for the browser profile. */
export function siteCases() {
  return suite.flatMap(id => {
    const { program, expected } = cairoCase(id);
    return expected ? [{ id, program, expected }] : [];
  });
}

// The browser needs the level-17 digests only. A fresh deployment computes
// these directly and never writes or serves the 244 MiB public archive.
async function frontier() {
  const file = Bun.file(target + '/public.bin');
  if (await file.exists())
    return new Uint8Array(await file.slice(0, frontierBytes).arrayBuffer());
  await import('../kernels/enable');
  return preprocess().tree.levels[17]!;
}

if (import.meta.main) {
  const cases = siteCases();
  if (cases.length !== 7) throw Error('expected seven pinned browser fixtures');
  const index = await frontier();
  if (createHash('sha256').update(index).digest('hex') !==
      '955304c425bdbb64cc1b3097aab984152c913a8a825cff70b88a916130da903b')
    throw Error('incorrect public frontier, rebuild with bun run build:public');

  const build = await Bun.build({
    entrypoints: ['packages/app/worker.ts'],
    target: 'browser',
    format: 'esm',
    minify: true,
    outdir: out,
  });
  if (!build.success) throw new AggregateError(build.logs);
  writeFileSync(out + '/cases.json', JSON.stringify(cases));
  writeFileSync(out + '/frontier.bin', index);
  for (const name of ['stwo.wasm', 'threads.wasm'])
    copyFileSync(target + '/' + name, out + '/' + name);
  copyFileSync(target + '/browser/cairo/browser.js', out + '/browser.js');
  copyFileSync(target + '/browser/core/src/stark/lane-worker.js', out + '/lane-worker.js');
  for (const name of ['vm.mjs', 'cairo.wasm', 'book.wasm'])
    copyFileSync(vendor + '/' + name, out + '/' + name);
  copyFileSync(vendor + '/LICENSE', out + '/cairo-vm-c-LICENSE.txt');
  copyFileSync('LICENSE.md', out + '/tstwo-LICENSE.txt');
}
