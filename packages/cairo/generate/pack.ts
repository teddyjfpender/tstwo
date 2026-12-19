import { brotliCompressSync, constants } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
const [air, rows] = process.argv.slice(2);
const parse = (s: string) =>
  readFileSync(s, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
writeFileSync(
  'packages/cairo/protocol/components.br',
  brotliCompressSync(JSON.stringify([parse(air!), parse(rows!)]), {
    params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
  }),
);
