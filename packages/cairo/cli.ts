import { writeFileSync } from 'node:fs';
import { proveCairo, type CairoOptions } from './index';

export function main([compiled, params, output]: string[], options: Omit<CairoOptions, 'params'> = {}) {
  if (!compiled || !params || !output)
    throw new Error('Usage: bun run cairo:prove compiled.json params.json proof.json');
  const { proof, stark, bincode } = proveCairo(compiled, { ...options, params });
  writeFileSync(output, output.endsWith('.bin') ? bincode : proof, { flag: 'wx' });
  console.log('Verified Cairo proof', bincode.length, 'bincode bytes, inner StarkProof', stark.length, 'bytes');
}
if (import.meta.main) main(process.argv.slice(2), { scratch: process.env.CAIRO_SCRATCH });
