// Bundle the same benchmark for Node.js and Bun. Use exactly the same
// accelerator as the preloaded conformance suite.
import { enableProverKernels } from '../packages/core/index';
import { readFileSync } from 'node:fs';
enableProverKernels(readFileSync('kernels/target/stwo.wasm'));
await import('./proof.bench');
