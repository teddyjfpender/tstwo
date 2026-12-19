import { writeFileSync } from 'node:fs';
import { proveCairo } from './index';
const [compiled, params, output] = process.argv.slice(2);
if (!compiled || !params || !output)
  throw new Error('Usage: bun run cairo:prove compiled.json params.json proof.json');
const { proof, stark, bincode } = proveCairo(compiled, { params, scratch: process.env.CAIRO_SCRATCH });
writeFileSync(output, output.endsWith('.bin') ? bincode : proof, { flag: 'wx' });
console.log(
  'Verified Cairo proof',
  bincode.length,
  'bincode bytes, inner StarkProof',
  stark.length,
  'bytes',
);
