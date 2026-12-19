import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { prove } from '../../packages/core/index';
import { cases } from './cases';

const dir = process.argv[2] ?? 'target/typescript';
mkdirSync(dir, { recursive: true });
for (const { name, air, trace, config, preprocessed } of cases()) {
  writeFileSync(join(dir, name + '.bin'), prove(air, trace, config, preprocessed));
}
