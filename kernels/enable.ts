import { enableProverKernels } from '../packages/core/index';
import { readFileSync } from 'node:fs';
enableProverKernels(readFileSync(new URL('./target/stwo.wasm', import.meta.url)));
