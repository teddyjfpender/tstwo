import { expect, test } from 'bun:test';
import { Blake2sChannel } from '../../src/channel/blake2';
import { Poseidon252Channel } from '../../src/channel/poseidon';
import { P } from '../../src/fields/m31';
import { box, type Q } from '../../src/stark/math';
import { draw, mixSamples } from '../../src/stark/transcript';

test('sample absorption matches the field API across empty columns and block boundaries', () => {
  for (const count of [0, 1, 4, 1024, 1025, 2049]) {
    const column = Array.from({ length: count }, (_, i): Q => [i, P - 1 - i, 0, i + 1]);
    const samples = [[[], column], [column, []], []];
    const expected = Blake2sChannel.create();
    const actual = Blake2sChannel.create();
    expected.mix_felts(samples.flat(2).map(box));
    mixSamples(actual, samples);
    expect(actual.digestBytes()).toEqual(expected.digestBytes());
    expect(draw(actual)).toEqual(draw(expected));
  }
});

test('sample absorption preserves the Poseidon channel and rejects noncanonical limbs', () => {
  const samples: Q[][][] = [[[[1, 2, 3, 4]], [], [[5, 6, 7, 8]]]];
  const expected = Poseidon252Channel.create();
  const actual = Poseidon252Channel.create();
  expected.mix_felts(samples.flat(2).map(box));
  mixSamples(actual, samples);
  expect(draw(actual)).toEqual(draw(expected));
  const ch = Blake2sChannel.create(), initial = ch.digestBytes();
  for (const value of [P, -1, 0.1, NaN]) {
    expect(() => mixSamples(ch, [[[[1, 2, 3, value]]]])).toThrow('noncanonical sample');
    expect(ch.digestBytes()).toEqual(initial);
  }
});
