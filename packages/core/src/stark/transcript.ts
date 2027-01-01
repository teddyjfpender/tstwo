import type { Blake2sChannel } from '../channel/blake2';
import { Poseidon252Channel } from '../channel/poseidon';
import { P } from '../fields/m31';
import { Queries } from '../queries';
import { Blake2sHash, Blake2sHasher } from '../vcs/blake2_hash';
import { Poseidon252MerkleChannel } from '../vcs/poseidon252_merkle';
import { fastGrind } from './accelerator';
import type { Config } from './codec';
import { Block } from './hash';
import { box, check, unbox, type Q } from './math';
import type { Hash } from './merkle';
import type { Grind, Plan } from './plan';
import { felt } from './poseidon';

export type Transcript = Blake2sChannel | Poseidon252Channel;
export function mix(ch: Transcript, root: Hash) {
  if (ch instanceof Poseidon252Channel) return Poseidon252MerkleChannel.mixRoot(ch, felt(root));
  ch.updateDigest(Blake2sHasher.concatAndHash(ch.digest(), new Blake2sHash(root)));
}
export const draw = (ch: Transcript) => unbox(ch.draw_felt());

// The BLAKE2s transcript absorbs the four little-endian limbs of each
// sample in tree, column and mask order. Keep them unboxed throughout.
export function mixSamples(ch: Transcript, samples: Q[][][]) {
  if (ch instanceof Poseidon252Channel) return ch.mix_felts(samples.flat(2).map(box));
  const words: number[] = [];
  for (const tree of samples)
    for (const column of tree)
      for (const q of column) {
        for (let i = 0; i < 4; i++) {
          const x = q[i]!;
          check(Number.isInteger(x) && x >= 0 && x < P, 'noncanonical sample');
          words.push(x);
        }
      }
  ch.mix_u32s(words);
}

// A caller can bound a search by high nonce words. The default covers all u64 values.
export function grind(ch: Transcript, bits: number, highWords = 2 ** 32): bigint {
  check(Number.isSafeInteger(highWords) && highWords >= 0 && highWords <= 2 ** 32, 'invalid nonce range');
  if (ch instanceof Poseidon252Channel) {
    for (let i = 0n, end = BigInt(highWords) << 32n; i < end; i++) {
      const candidate = ch.clone();
      candidate.mix_u64(i);
      if (candidate.trailing_zeros() >= bits) return i;
    }
    throw new Error('nonce exhausted');
  }
  const block = new Block();
  const bytes = ch.digestBytes();
  const nonce = fastGrind(bytes, bits, highWords);
  if (nonce !== undefined) return nonce;
  const input = new DataView(bytes.buffer, bytes.byteOffset);
  for (let j = 0; j < 8; j++) block.words[j] = input.getUint32(4 * j, true);
  const digest = new Uint8Array(32),
    view = new DataView(digest.buffer);
  const mask = 2 ** bits - 1;
  for (let hi = 0; hi < highWords; hi++) {
    block.words[9] = hi;
    for (let lo = 0; lo < 2 ** 32; lo++) {
      block.words[8] = lo;
      block.write(40, view, 0);
      if ((view.getUint32(0, true) & mask) === 0) return (BigInt(hi) << 32n) + BigInt(lo);
    }
  }
  throw new Error('nonce exhausted');
}
// Small searches are faster on the CPU. The caller always mixes and checks
// the chosen nonce on the original transcript, regardless of backend.
export function* grindPlan(ch: Transcript, bits: number): Plan<bigint> {
  if (!(ch instanceof Poseidon252Channel) && bits >= 18 && bits <= 32) {
    const job: Grind = {
      kind: 'grind', n: 2 ** Math.min(20, bits), bits, digest: ch.digestBytes(),
    };
    if ((yield job) === true && job.nonce !== undefined) return job.nonce;
  }
  return grind(ch, bits);
}
export function queries(ch: Transcript, c: Config, log: number, nonce: bigint) {
  ch.mix_u64(nonce);
  check(ch.trailing_zeros() >= c.powBits, 'invalid proof of work');
  return [...Queries.generate(ch, log, c.queries).positions];
}
