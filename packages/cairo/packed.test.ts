import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Tree } from '@tstwo/core/protocol';
import { usingKernels } from '../core/src/stark/accelerator';
import { hashLevel } from '../core/src/stark/hash';
import { createCairoProver } from './browser';
import { parallelHashing } from './parallel';
import { frontierBytes, loadPages, pageBytes, preprocess, publicColumns, publicRows } from './public';

test.skipIf(!usingKernels())(
  'shared Merkle slots preserve row order across reuse and partial batches',
  async () => {
    const n = 262144 + 12;
    const children = Uint8Array.from({ length: 64 * n }, (_, i) => (i >>> 10) ^ i);
    const row = (i: number) => [i, i + 1, 7, i >>> 8];
    const publicRow = new Uint32Array(57);
    const wide = (i: number) => {
      publicRow[0] = i;
      publicRow[56] = i * 17;
      return publicRow;
    };
    const levels = () => [
      hashLevel(n, undefined, row),
      hashLevel(n, children),
      hashLevel(n, children, row),
      hashLevel(n, children, wide),
    ];
    const expected = levels();
    const stop = await parallelHashing(
      readFileSync(new URL('../../kernels/target/stwo.wasm', import.meta.url)),
      4,
    );
    try {
      expect(levels().every((v, i) => Buffer.from(v.buffer).equals(expected[i]!))).toBe(true);
    } finally {
      await stop();
    }
  },
  60000,
);

const message = (e: Error) => e.message;

test.skipIf(!usingKernels())('paged preprocessing keeps only the smaller public inputs dense', () => {
  const p = preprocess({
    frontier: new Uint8Array(frontierBytes),
    readPublic: () => Promise.reject(Error('unexpected page read')),
  });
  expect(p.pages?.size).toBe(0);
  const metadata = publicColumns();
  for (const [i, col] of metadata.entries()) {
    const size = col.log > 20 ? 0 : 2 ** col.log;
    expect(p.polys[i]!.length).toBe(size);
    expect(p.ext[i]!.length).toBe(2 * size);
    const raw = p.rawColumns![i]!;
    expect(raw.length).toBe(size);
    if (size) expect(raw[size - 1]).toBe(col.value(size - 1));
  }
  for (const bits of [4, 9]) {
    for (const part of [0, 1]) {
      const xor = metadata.findIndex(c => c.name === 'bitwise_xor_' + bits + '_' + part);
      const range = metadata.findIndex(c => c.name === 'range_check_' + bits + '_' + bits + '_column_' + part);
      for (const columns of [p.rawColumns!, p.polys, p.ext])
        expect(columns[xor]).toBe(columns[range]!);
    }
  }
}, 60000);

test('paged public rows reproduce dense paths and authenticate each requested page once', async () => {
  const roots = new Uint8Array(frontierBytes);
  const ext = [256, 128, 64, 32].map((size, k) =>
    Uint32Array.from({ length: size * 3 }, (_, i) => 1000 * k + i));
  const dense = publicRows(ext);
  Tree.fillFrontier(25, 17, dense, roots, 1, 3);
  const reference = Tree.fromFrontier(25, 17, dense, roots);
  const pages = new Map<number, Uint32Array>();
  const rows = publicRows(ext.map(() => new Uint32Array()), false, pages);
  const p = { rows, pages, tree: Tree.fromFrontier(25, 17, rows, roots) };
  const data = [1, 2].map(index => {
    const words = new Uint32Array(pageBytes / 4);
    let start = 0;
    for (const col of ext) {
      const n = col.length / 3;
      words.set(col.subarray(index * n, (index + 1) * n), start);
      start += n;
    }
    return new Uint8Array(words.buffer);
  });
  const qs = [256, 511, 512, 767];
  let reads = 0;
  const open = () => loadPages(p, (offset, length) => {
    expect(length).toBe(pageBytes);
    reads++;
    return Promise.resolve(data[(offset - frontierBytes) / pageBytes - 1]!);
  }, qs, 25);
  await open();
  expect(reads).toBe(2);
  expect(pages.size).toBe(2);
  for (const [k, col] of ext.entries()) {
    expect(rows.columns?.has(25 - k)).toBe(false);
    for (const q of qs) expect(rows.get(25 - k)!(q >>> k)[0]).toBe(col[q >>> k]!);
  }
  const positions = new Map([[25, qs]]);
  expect(p.tree.open(positions)).toEqual(reference.open(positions));
  data[1]![0]! ^= 1;
  expect(rows.get(25)!(512)[0]).toBe(512);
  expect(await open().catch(message)).toBe('incorrect public page');
  expect(pages.size).toBe(0);
  expect(() => rows.get(25)!(256)).toThrow('missing public page');
  expect(await loadPages(p, () => Promise.resolve(data[0]!.subarray(1)), [0], 25).catch(message))
    .toBe('invalid public page length');
  expect(await loadPages({ tree: reference }, () => Promise.resolve(data[0]!), [0], 25).catch(message))
    .toBe('expected paged preprocessing');
});

test('a failed archive batch drains sibling reads before allowing a retry', async () => {
  const pages = new Map<number, Uint32Array>();
  const rows = publicRows([], false, pages);
  const tree = Tree.fromFrontier(25, 17, rows, new Uint8Array(frontierBytes));
  for (const sync of [true, false]) {
    const events: string[] = [];
    const read = (offset: number) => {
      if (offset === frontierBytes) {
        if (sync) throw Error('sync failure');
        return Promise.reject(Error('async failure'));
      }
      return new Promise<Uint8Array>(resolve => setTimeout(() => {
        events.push('drained');
        resolve(new Uint8Array(pageBytes));
      }, 0));
    };
    await loadPages({ tree, rows, pages }, read, [0, 256], 25).catch(e => events.push(message(e)));
    expect(events).toEqual(['drained', sync ? 'sync failure' : 'async failure']);
    expect(pages.size).toBe(0);
  }
});

test('standalone public archives reject truncated indices and incompatible sources', () => {
  const readPublicSync = (offset: number, bytes: number) => {
    expect([offset, bytes]).toEqual([0, frontierBytes]);
    return new Uint8Array(1);
  };
  expect(() => preprocess({ readPublicSync })).toThrow('invalid public index');
  for (const options of [
    { pedersen: true },
    { frontier: new Uint8Array(1) },
    { readPublic: async () => new Uint8Array(1) },
  ]) expect(() => preprocess({ ...options, readPublicSync })).toThrow('incompatible public data options');
});

test('public index reads exclude concurrent proofs and recover after failure', async () => {
  const readPublic = () => Promise.resolve(new Uint8Array());
  expect(() => preprocess({ pedersen: true, readPublic })).toThrow('incompatible public data options');
  expect(await createCairoProver(true, { readPublic }).catch(message)).toBe('incompatible public data options');
  const prover = await createCairoProver(false, { readPublic });
  const prove = () => prover.prove(new Uint8Array()).catch(message);
  const first = prove();
  const second = prove();
  expect(() => prover.close()).toThrow('busy');
  expect(await second).toBe('prover busy');
  expect(await first).toBe('invalid public index');
  expect(await prove()).toBe('invalid public index');
  prover.close();
});

test.skipIf(!usingKernels())('a corrupt public root cannot poison subsequent archive reads', async () => {
  let reads = 0;
  const prover = await createCairoProver(false, {
    async readPublic() {
      return new Uint8Array(++reads === 1 ? frontierBytes : 0);
    },
  });
  try {
    const prove = () => prover.prove(new Uint8Array()).catch(message);
    expect(await prove()).toBe('unexpected Cairo preprocessed root');
    expect(await prove()).toBe('invalid public index');
    expect(reads).toBe(2);
  } finally {
    prover.close();
  }
}, 30000);
