import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { blake2sKernels } from './blake2s';

const modules = ['field', 'domain', 'transform', 'air', 'table', 'scan', 'sampling', 'quotient', 'fri', 'merkle'];
const sources = modules.map(name => readFileSync(`kernels/${name}.asc`, 'utf8'));
sources.push(blake2sKernels());

mkdirSync('kernels/target', { recursive: true });
writeFileSync('kernels/target/assembly.ts', sources.join('\n'));
function compile(name: string, flags: string[] = []) {
  execFileSync('node_modules/.bin/asc', [
    'kernels/target/assembly.ts',
    '--enable', 'simd',
    ...flags,
    '--runtime', 'stub',
    '--optimize',
    '--noAssert',
    '-o', `kernels/target/${name}.wasm`,
  ], { stdio: 'inherit' });
}

compile('stwo');
if (process.env.STWO_THREADS) {
  compile('threads', ['--enable', 'threads', '--sharedMemory', '--importMemory', '--maximumMemory', '8192']);
}
