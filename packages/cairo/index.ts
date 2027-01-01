import { checkNativeCairo } from './check';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptCairo, encodeCairoInput, type VmOutput } from './adapter';
import { cairoStarkBytes, assertProgram, encodeDecodedCairoProof } from './proof';
export { adaptCairo, encodeCairoInput, cairoStarkBytes, type VmOutput };
const here = fileURLToPath(new URL('.', import.meta.url));
export const checkout = join(here, 'native/target/cairo-ref/stwo_cairo_prover');
export const driver = join(checkout, 'target/release/tstwo_cairo');
export interface CairoOptions {
  /** Explicit trusted verifier configuration, never selected by the proof. */
  params: string;
  /** Optional absolute path to a separately built copy of the pinned driver. */
  executable?: string;
  /** Set this to a disk-backed directory for memory-constrained Linux hosts. */
  scratch?: string;
}
export function runNative(opts: CairoOptions, command: string, input: string, output: string) {
  const env = { ...process.env };
  if (opts.scratch) env.TSTWO_DISK_SCRATCH = '1';
  execFileSync(
    resolve(opts.executable ?? driver),
    [command, resolve(input), resolve(output), resolve(opts.params)],
    {
      cwd: opts.scratch ?? process.cwd(),
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
}
function withTemp<T>(opts: CairoOptions, fn: (dir: string) => T) {
  const dir = mkdtempSync(join(resolve(opts.scratch ?? process.cwd()), '.tstwo-cairo-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Executes the pinned Cairo VM. Relocation and the Stwo frontend run in TS. */
export function cairoInput(compiled: string, opts: CairoOptions) {
  return withTemp(opts, (d) => {
    const vm = join(d, 'vm.json');
    runNative(opts, 'vm', compiled, vm);
    return adaptCairo(JSON.parse(readFileSync(vm, 'utf8')));
  });
}
/** Hybrid backend. Native Cairo AIR, witness expansion, PCS and FRI.
 * Returns the complete Cairo proof as well as the inner Stwo bincode. */
export function proveCairo(compiled: string, opts: CairoOptions) {
  return withTemp(opts, (d) => {
    const input = join(d, 'input.json'),
      path = join(d, 'proof.json');
    const witness = cairoInput(compiled, opts);
    writeFileSync(input, encodeCairoInput(witness));
    runNative(opts, 'prove', input, path);
    const proof = readFileSync(path);
    const decoded = checkNativeCairo(proof, JSON.parse(readFileSync(path + '.sizes', 'utf8')));
    assertProgram(readFileSync(compiled), decoded.raw.claim.public_data);
    const { stark, bincode } = encodeDecodedCairoProof(decoded);
    if (!readFileSync(path + '.full.bin').equals(bincode))
      throw new Error('Cairo serialization differs from Rust');
    if (!readFileSync(path + '.bin').equals(stark))
      throw new Error('Stwo serialization differs from Rust');
    return { proof, stark, bincode };
  });
}
/** Verify proof bytes and bind them to the expected program, preprocessing
 * commitment and complete public data (including output and segment pointers). */
export function verifyCairoOrThrow(
  compiled: string,
  proof: Uint8Array,
  opts: CairoOptions,
  expected: { preprocessedRoot: Uint8Array; publicData: unknown },
) {
  return withTemp(opts, (d) => {
    const path = join(d, 'incoming.json');
    writeFileSync(path, proof);
    runNative(opts, 'verify', path, path);
    const { raw: decoded } = checkNativeCairo(proof, JSON.parse(readFileSync(path + '.sizes', 'utf8')));
    assertProgram(readFileSync(compiled), decoded.claim.public_data);
    if (
      !Buffer.from(decoded.stark_proof.commitments[0]!).equals(expected.preprocessedRoot) ||
      !isDeepStrictEqual(decoded.claim.public_data, expected.publicData)
    )
      throw new Error('unexpected Cairo statement');
  });
}

export { executeCairo } from './vm';
export { expandWitness } from './witness';
export { preprocess, type Preprocessing } from './public';
export { proveCairoStandalone, checkCairoExecution, type ProvingOptions } from './prove';
