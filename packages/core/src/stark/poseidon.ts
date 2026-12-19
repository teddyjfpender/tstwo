import { FieldElement252 } from '../channel/poseidon';
import { M31 } from '../fields/m31';
import { Poseidon252MerkleHasher } from '../vcs/poseidon252_merkle';

export function felt(bytes: Uint8Array): FieldElement252 {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  return FieldElement252.from(n);
}
export function poseidonNode(left?: Uint8Array, right?: Uint8Array, row?: ArrayLike<number>) {
  return Poseidon252MerkleHasher.hashNode(
    left && right ? [felt(left), felt(right)] : undefined,
    row ? Array.from(row, (v) => M31.from_u32_unchecked(v)) : [],
  ).toBytesBe();
}
export function poseidonLevel(n: number, children?: Uint8Array, row?: (i: number) => ArrayLike<number>) {
  const out = new Uint8Array(n * 32);
  for (let i = 0; i < n; i++) {
    out.set(
      poseidonNode(
        children?.subarray(64 * i, 64 * i + 32),
        children?.subarray(64 * i + 32, 64 * i + 64),
        row?.(i),
      ),
      32 * i,
    );
  }
  return out;
}
