import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
export default JSON.parse(
  brotliDecompressSync(readFileSync(new URL('./protocol/components.br', import.meta.url))).toString(),
);
