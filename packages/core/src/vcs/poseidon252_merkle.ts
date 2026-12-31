import { poseidonHash, poseidonHashMany } from '../channel/hades';
import type { MerkleHasher } from './ops';
import type { HashLike } from './hash';
import { FieldElement252, Poseidon252Channel } from '../channel/poseidon';
import type { MerkleChannel, Channel } from '../channel';
import type { M31 as BaseField } from '../fields/m31';

const ELEMENTS_IN_BLOCK = 8;

/**
 * Poseidon252 Merkle hasher implementation.
 */
export class Poseidon252MerkleHasher implements MerkleHasher<FieldElement252> {
  /** Hash a node in the Merkle tree using Poseidon252. */
  hashNode(
    childrenHashes: [FieldElement252, FieldElement252] | undefined,
    columnValues: readonly BaseField[]
  ): FieldElement252 {
    const values: bigint[] = [];

    // Add children hashes if present
    if (childrenHashes) {
      values.push(childrenHashes[0].toBigInt());
      values.push(childrenHashes[1].toBigInt());
    }

    // Pack eight 31-bit limbs, right-padding only the final block.
    for (let i = 0; i < columnValues.length; i += ELEMENTS_IN_BLOCK) {
      let word = 0n;
      for (let j = 0; j < ELEMENTS_IN_BLOCK; j++)
        word = (word << 31n) + BigInt(columnValues[i + j]?.value ?? 0);
      values.push(word);
    }

    return FieldElement252.from(poseidonHashMany(values));
  }

  /** Static version of hashNode for convenience */
  static hashNode(
    childrenHashes: [FieldElement252, FieldElement252] | undefined,
    columnValues: readonly BaseField[]
  ): FieldElement252 {
    const hasher = new Poseidon252MerkleHasher();
    return hasher.hashNode(childrenHashes, columnValues);
  }
}

// Make FieldElement252 implement HashLike
declare module '../channel/poseidon' {
  interface FieldElement252 extends HashLike {
    asBytes(): Uint8Array;
    toString(): string;
    equals(other: HashLike): boolean;
  }
}

/**
 * Poseidon252 Merkle channel implementation.
 */
export class Poseidon252MerkleChannel implements MerkleChannel<FieldElement252> {
  /** Mix a root hash into the channel. */
  mix_root(channel: Channel, root: FieldElement252): void {
    if (!(channel instanceof Poseidon252Channel)) {
      throw new Error('Expected Poseidon252Channel');
    }

    // Update the channel's digest by hashing current digest with the root
    const newDigest = FieldElement252.from(
      poseidonHash(channel.digest().toBigInt(), root.toBigInt())
    );
    channel.updateDigest(newDigest);
  }

  /** Static version of mix_root for convenience */
  static mixRoot(channel: Poseidon252Channel, root: FieldElement252): void {
    const merkleChannel = new Poseidon252MerkleChannel();
    merkleChannel.mix_root(channel, root);
  }
}
