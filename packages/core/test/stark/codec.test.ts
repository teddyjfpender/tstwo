import { expect, test } from 'bun:test';
import { decode, encode, type Proof } from '../../src/stark/codec';

function example(hash: 'blake2s' | 'poseidon252'): Proof {
  const root = new Uint8Array(32), sibling = root.slice();
  sibling[31] = 23;
  return {
    config: { hash, powBits: 5, logBlowup: 1, logLast: 0, queries: 3 },
    roots: [root, sibling],
    samples: [[], [[], [[1, 2, 3, 4], [5, 6, 7, 8]]]],
    paths: [[], [sibling, root]],
    values: [[], [3, 2, 1]],
    nonce: (1n << 63n) + 1n,
    layers: [
      { root, witness: [[9, 10, 11, 12]], hashes: [] },
      { root: sibling, witness: [], hashes: [root] },
    ],
    last: [[0, 0, 0, 0]],
  };
}

for (const kind of ['blake2s', 'poseidon252'] as const)
  test(kind + ' bincode sections round trip with no trailing capacity', () => {
    const p = example(kind), bytes = encode(p);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    const parse = (data: Uint8Array) => decode(data, p.config, [[], [0, 2]], 2);
    expect(parse(bytes)).toEqual(p);
    expect(() => parse(bytes.subarray(0, bytes.length - 1))).toThrow();
    const extra = new Uint8Array(bytes.length + 1);
    extra.set(bytes);
    expect(() => parse(extra)).toThrow('trailing bytes');
  });

test('a malformed fixed-width digest cannot shift later bincode sections', () => {
  const p = example('blake2s');
  p.layers[1]!.hashes[0] = new Uint8Array(31);
  expect(() => encode(p)).toThrow('invalid BLAKE2s digest');
});
