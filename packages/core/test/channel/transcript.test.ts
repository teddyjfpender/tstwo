import { test, expect } from 'bun:test';
import { Blake2sChannel, ChannelTime, Poseidon252Channel } from '../../src/channel';
import { LoggingChannel, LoggingMerkleChannel } from '../../src/channel/logging_channel';
import { FieldElement252 } from '../../src/channel/poseidon';
import { Poseidon252MerkleChannel } from '../../src/vcs/poseidon252_merkle';
import { Blake2sHash, Blake2sHasher } from '../../src/vcs/blake2_hash';
import { Blake3Hash } from '../../src/vcs/blake3_hash';
import { FriConfig } from '../../src/fri';

test('draw, mix and fork transitions follow the immutable clock model', () => {
  for (const raw of [Blake2sChannel.create(), Poseidon252Channel.create()]) {
    const logged = LoggingChannel.create(raw), reference = raw.clone();
    let time = ChannelTime.create();
    for (const action of ['draw','draw','mix','fork','draw','mix']) {
      if (action === 'draw') {
        expect(logged.draw_random_bytes()).toEqual(reference.draw_random_bytes());
        time = time.inc_sent();
      } else if (action === 'mix') {
        logged.mix_u32s([1,2]);
        reference.mix_u32s([1,2]);
        time = time.inc_challenges();
      } else {
        expect(logged.clone().draw_felt()).toEqual(reference.clone().draw_felt());
      }
      expect(logged.getChannelTime()).toEqual(time);
      expect(logged.trailing_zeros()).toBe(reference.trailing_zeros());
      expect(logged.channel.digest()).toEqual(reference.digest());
    }
  }
  expect(() => ChannelTime.fromValues(-1,0)).toThrow();
  expect(() => ChannelTime.fromValues(0,-1)).toThrow();
  expect(() => Object.assign(ChannelTime.create(), {n_sent: 1})).toThrow('read-only');
});

test('root logging preserves the byte window and delegates native root mixing', () => {
  const channel = Blake2sChannel.create(), expected = channel.clone();
  const opaque = LoggingChannel.create(channel);
  LoggingChannel.create(opaque).mix_u32s([7]);
  expected.mix_u32s([7]);
  const bytes = Uint8Array.of(99,1,2,3,4,98).subarray(1,5);
  LoggingMerkleChannel.create().mix_root(channel, {bytes});
  expected.mix_u32s([0x04030201]);
  expect(channel.digestBytes()).toEqual(expected.digestBytes());
  const native = Object.assign(channel, {mix_root: (word: number) => channel.mix_u32s([word])});
  const debug = console.debug, lines: string[] = [];
  try {
    console.debug = (s: string) => { lines.push(s); };
    LoggingMerkleChannel.withConsoleLogging().mix_root(native, 9);
    expected.mix_u32s([9]);
    expect(LoggingChannel.withConsoleLogging(native).draw_felt()).toEqual(expected.draw_felt());
    expect(lines).toHaveLength(6);
  } finally { console.debug = debug; }
  expect(() => new Poseidon252MerkleChannel().mix_root(channel, FieldElement252.zero())).toThrow();
});

test('FRI transcript uses blowup, query count and last layer in Rust order', () => {
  const cfg = FriConfig.new(2,3,5);
  expect(cfg.lastLayerDomainSize()).toBe(32);
  expect(cfg.securityBits()).toBe(15);
  const a = Blake2sChannel.create(), b = a.clone();
  cfg.mixInto(a);
  for (const n of [3,5,2]) b.mix_u64(n);
  expect(a.digestBytes()).toEqual(b.digestBytes());
  expect(() => FriConfig.new(0,1,0)).toThrow();
  expect(() => Poseidon252Channel.create().mix_u64(-1)).toThrow();
  expect(() => FieldElement252.from(-1)).toThrow();
  expect(() => FieldElement252.zero().floorDiv(FieldElement252.zero())).toThrow();
});

test('hash reset starts a fresh stream and differing lengths compare unequal', () => {
  const h = new Blake2sHasher();
  h.update('abc');
  expect(h.finalizeReset()).toEqual(Blake2sHasher.hash('abc'));
  expect(h.finalize()).toEqual(Blake2sHasher.hash(''));
  for (const Hash of [Blake2sHash, Blake3Hash]) {
    const truncated = Object.assign(new Hash(), {bytes: new Uint8Array(31)});
    expect(new Hash().equals(truncated)).toBeFalse();
  }
});
