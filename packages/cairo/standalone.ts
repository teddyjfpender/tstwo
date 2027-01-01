import {
  closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, truncateSync, writeFileSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { check, enableProverKernels } from '@tstwo/core/protocol';
import { parallelPreprocess, parallelHashing, prepareMappedPoints } from './parallel';
import { preprocess } from './public';
import { proveCairoStandalone } from './prove';

function archiveReader(fd: number) {
  return (offset: number, length: number) => {
    const bytes = new Uint8Array(length);
    const n = readSync(fd, bytes, 0, length, offset);
    return bytes.subarray(0, n);
  };
}

async function main() {
  const [params, ...args] = process.argv.slice(2);
  if (!params || args.length < 2 || args.length % 2)
    throw Error('Expected params.json compiled.json proof.bin [compiled.json proof.bin ...]');
  const cfg = JSON.parse(readFileSync(params, 'utf8'));
  const { pow_bits: powBits, fri_config: f } = cfg.pcs_config;
  const pedersen = cfg.preprocessed_trace === 'canonical';
  check(
    (pedersen || cfg.preprocessed_trace === 'canonical_without_pedersen') &&
      cfg.channel_hash === 'blake2s' &&
      f.log_blowup_factor === 1 &&
      f.log_last_layer_degree_bound === 0,
    'unsupported Cairo profile',
  );
  const wasm = readFileSync('kernels/target/stwo.wasm');
  enableProverKernels(wasm);
  const workers = Number(process.env.CAIRO_WORKERS ?? 4);
  check(Number.isInteger(workers) && workers >= 1 && workers <= 32, 'invalid worker count');
  const mapped = typeof Bun !== 'undefined' && process.platform !== 'win32';
  const dir = mapped
    ? mkdtempSync(join(resolve(process.env.CAIRO_SCRATCH ?? '.'), '.tstwo-cairo-'))
    : undefined;
  const start = performance.now();
  function progress(stage: string) {
    if (mapped) Bun.gc(true);
    console.error(
      stage,
      Math.round(performance.now() - start),
      'ms',
      Math.round(process.memoryUsage().rss / 1048576),
      'MiB RSS',
    );
  }
  const store = (id: string, data: Uint8Array) => {
    if (!dir || data.length < 2 ** 22) return data;
    const file = join(dir, id);
    writeFileSync(file, data, { flag: 'wx' });
    const mappedFile = Bun.mmap(file, { shared: true });
    if (data.byteLength >= 2 ** 25) Bun.gc(true);
    return mappedFile;
  };
  let stop: (() => Promise<void>) | undefined;
  let archive: number | undefined;
  try {
    if (process.env.PUBLIC_ARCHIVE) {
      check(!pedersen, 'public archive does not contain Pedersen points');
      archive = openSync(process.env.PUBLIC_ARCHIVE, 'r');
    }
    const pointColumns =
      dir && pedersen && workers > 1 ? await prepareMappedPoints(dir, wasm, workers) : undefined;
    if (mapped || pedersen) stop = await parallelHashing(wasm, workers);
    const preprocessed = archive !== undefined
      ? preprocess({ store, readPublicSync: archiveReader(archive) })
      : mapped || pedersen || workers === 1
        ? preprocess({ pedersen, store, pointColumns })
        : await parallelPreprocess(wasm, workers);
    // The ordered preprocessing arrays now own the column references.
    if (pointColumns) pointColumns.polys.length = 0;
    stop ??= await parallelHashing(wasm, workers);
    progress('prepared');
    for (let i = 0; i < args.length; i += 2) {
      const output = args[i + 1]!;
      let next = 0;
      const before = performance.now();
      const p = proveCairoStandalone(readFileSync(args[i]!), {
        preprocessed,
        powBits,
        queries: f.n_queries,
        progress(stage) {
          // Quotients and openings read only the extended public columns.
          // Retire the last proof's mapped coefficients before storing FRI.
          if (dir && stage === 'samples' && i + 2 === args.length) {
            for (let j = 0; j < preprocessed.polys.length; j++)
              rmSync(join(dir, 'p' + j), { force: true });
            preprocessed.polys.length = 0;
          }
          progress(stage);
        },
        storeLayer: dir
          ? {
              keep: 18,
              allocate(words) {
                Bun.gc(true);
                const file = join(dir, 'layer' + i + '-' + next++);
                writeFileSync(file, '', { flag: 'wx' });
                truncateSync(file, 4 * words);
                const bytes = Bun.mmap(file, { shared: true });
                return new Uint32Array(bytes.buffer, bytes.byteOffset, words);
              },
            }
          : undefined,
      });
      writeFileSync(output, output.endsWith('.bin') ? p.bincode : p.json, { flag: 'wx' });
      if (dir) {
        for (let j = 0; j < next; j++) rmSync(join(dir, 'layer' + i + '-' + j), { force: true });
      }
      progress(output);
      console.log(
        JSON.stringify({
          program: args[i],
          bytes: p.bincode.length,
          proofMs: performance.now() - before,
          totalMs: performance.now() - start,
        }),
      );
    }
  } finally {
    if (archive !== undefined) closeSync(archive);
    await stop?.();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
if (isMainThread) await main();
