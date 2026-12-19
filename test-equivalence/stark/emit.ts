import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { state, mixed, gkrInputs } from './batches';
import { prove, proveGkr, proveBatch } from '../../packages/core/index';
import { cases } from './cases';

const dir = process.argv[2] ?? 'target/typescript';
mkdirSync(dir, { recursive: true });
for (const { name, air, trace, config, preprocessed } of cases()) {
  writeFileSync(join(dir, name + '.bin'), prove(air, trace, config, preprocessed));
}

for (const [name, create] of [
  ['mixed', mixed],
  ['state', state],
] as const) {
  const { airs, trace, config } = create(),
    batch = proveBatch(airs, trace, config);
  writeFileSync(join(dir, name + '.bin'), batch.proof);
  if (batch.claimedSums.length) {
    const words = Buffer.alloc(batch.claimedSums.length * 16);
    batch.claimedSums.flat().forEach((v, i) => words.writeUInt32LE(v, 4 * i));
    writeFileSync(join(dir, name + '.claims'), words);
  }
}
writeFileSync(join(dir, 'gkr.bin'), proveGkr(gkrInputs()));
