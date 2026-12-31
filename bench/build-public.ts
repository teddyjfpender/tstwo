import '../kernels/enable';
import { closeSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { pageBytes, preprocess } from '../packages/cairo/public';
import { publicRoot } from '../packages/cairo/prove';

const path = 'kernels/target/public.bin';
const { tree, ext } = preprocess();
if (Buffer.from(tree.root).toString('hex') !== publicRoot(false)) throw Error('invalid public root');
const fd = openSync(path + '.tmp', 'w');
try {
  writeFileSync(fd, tree.levels[17]!);
  const batch = 1024, words = new Uint32Array(batch * pageBytes / 4);
  const columns = ext.slice(0, 4);
  for (let start = 0; start < 1 << 17; start += batch) {
    let at = 0;
    for (let i = start; i < start + batch; i++) {
      for (const col of columns) {
        const n = col.length >>> 17;
        words.set(col.subarray(i * n, (i + 1) * n), at);
        at += n;
      }
    }
    writeFileSync(fd, words);
  }
} finally {
  closeSync(fd);
}
renameSync(path + '.tmp', path);
