import { test, expect } from 'bun:test';
import { blake2s } from '@noble/hashes/blake2.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { Blake2Stream, Blake3Stream } from '../src/vcs/digests';

test('streaming digests agree with independent implementations across block and tree boundaries', () => {
  for (const n of [0, 1, 63, 64, 65, 128, 1023, 1024, 1025, 2048, 4097, 16384, 19001]) {
    const input = Uint8Array.from({ length: n }, (_, i) => (i * 181 + (i >> 8)) & 255);
    for (const [stream, ref] of [[new Blake2Stream(), blake2s], [new Blake3Stream(), blake3]] as const) {
      for (let i = 0; i < n; i += 37) stream.update(input.subarray(i, i + 37));
      expect(stream.digest()).toEqual(new Uint8Array(ref(input)));
    }
  }
});
