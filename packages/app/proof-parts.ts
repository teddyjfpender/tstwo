import type { VmOutput } from '@tstwo/cairo';

export interface ProgramPart {
  data: string[];
}

/** The generator is resumed only with the checked public outputs of the last proof. */
export type ProgramStream = Generator<ProgramPart, void, bigint[]>;

export function publicOutput(vm: VmOutput): bigint[] {
  const cells = vm.relocatable_memory[2], offsets = vm.public_memory_offsets[2];
  if (!cells?.length || offsets?.length !== cells.length) throw Error('Missing public continuation');
  return cells.map((cell, i) => {
    if (offsets[i] !== i || !cell || !('Int' in cell)) throw Error('Invalid public continuation');
    return BigInt(cell.Int);
  });
}

type Part = {
  output: bigint[];
  bincode: Uint8Array;
  vmMs: number;
  proveMs: number;
  verifyMs: number;
  steps: number;
  upload: number;
  readback: number;
};

/** Keep only the checked state and digests between parts. A multi-proof result
 * identifies the ordered list by SHA-256 of the concatenated 32-byte digests.
 * An ordinary single proof keeps its original digest for Rust interop. */
export async function measureParts(programs: ProgramStream, parts: number,
  verify: (program: ProgramPart, part: number) => Promise<Part>) {
  const total = { vmMs: 0, proveMs: 0, verifyMs: 0, steps: 0, upload: 0, readback: 0, bytes: 0 };
  const digests = new Uint8Array(32 * parts);
  let next = programs.next();
  for (let i = 0; i < parts; i++) {
    if (next.done) throw Error('Missing proof part');
    const result = await verify(next.value, i + 1);
    for (const field of ['vmMs', 'proveMs', 'verifyMs', 'steps', 'upload', 'readback'] as const)
      total[field] += result[field];
    total.bytes += result.bincode.length;
    const digest = await crypto.subtle.digest('SHA-256', result.bincode);
    digests.set(new Uint8Array(digest), i * 32);
    next = programs.next(result.output);
  }
  if (!next.done) throw Error('Unexpected extra proof part');
  const hash = parts === 1 ? digests : new Uint8Array(await crypto.subtle.digest('SHA-256', digests));
  const sha256 = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
  return { ...total, parts, sha256 };
}
