import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { blake2s } from '@noble/hashes/blake2.js';
import { prove, verify, verifyOrThrow, traceCommitment, M31, P } from '../../packages/core/index';
import { Block, hashLevel } from '../../packages/core/src/stark/hash';
import { Domain, at } from '../../packages/core/src/stark/math';
import { decode, encode } from '../../packages/core/src/stark/codec';
import { cases, fib } from './cases';
import { Queries } from '../../packages/core/src/queries';
import {
  CanonicCoset,
  CircleEvaluation,
  CirclePoly,
  QM31,
  WideFibonacciComponent,
} from '../../packages/core/index';

const fixtures = cases();
const reference = (name: string) =>
  new Uint8Array(readFileSync(new URL('./vectors/' + name + '.bin', import.meta.url)));
for (const { name, air, trace, config, preprocessed } of fixtures) {
  test(name + ' matches every Rust proof byte and verifies independently', () => {
    const rust = reference(name);
    const bytes = prove(air, trace, config, preprocessed);
    expect(bytes).toEqual(rust);
    verifyOrThrow(air, rust, config);
    const copy = new Uint8Array(rust.length + 8);
    copy.set(rust, 3);
    expect(verify(air, copy.subarray(3, 3 + rust.length), config)).toBe(true);
    const root = traceCommitment(trace, config.logBlowup, config.hash);
    expect(verify(air, rust, { ...config, traceRoot: root })).toBe(true);
    expect(verify(air, rust, { ...config, queries: config.queries + 1 })).toBe(false);
    expect(verify(air, copy.subarray(3), config)).toBe(false);
    expect(verify(air, rust.slice(0, -1), config)).toBe(false);
  });
}

const sheet = fixtures.find((v) => v.name === 'sheet')!;
const { air, config } = sheet;
const read = () => decode(reference('sheet'), config, [[], [1, 1, 1], [1, 1, 1, 1]], 5);
const mutations: Record<string, (p: ReturnType<typeof read>) => void> = {
  'preprocessed tree': (p) => {
    p.roots[0]![1]! ^= 1;
  },
  'trace commitment': (p) => {
    p.roots[1]![0]! ^= 1;
  },
  'composition commitment': (p) => {
    p.roots[2]![0]! ^= 1;
  },
  'trace OODS': (p) => {
    p.samples[1]![0]![0]![0]! ^= 1;
  },
  'composition OODS': (p) => {
    p.samples[2]![3]![0]![0] = 1;
  },
  'noncanonical limb': (p) => {
    p.samples[2]![3]![0]![0] = P;
  },
  'trace Merkle sibling': (p) => {
    p.paths[1]![0]![0]! ^= 1;
  },
  'composition opening': (p) => {
    p.values[2]![0]! ^= 1;
  },
  'missing query': (p) => {
    p.values[1]!.pop();
  },
  'unused Merkle sibling': (p) => {
    p.paths[2]!.push(new Uint8Array(32));
  },
  'PoW nonce': (p) => {
    p.nonce ^= 1n << 53n;
  },
  'FRI root': (p) => {
    p.layers[0]!.root[0]! ^= 1;
  },
  'FRI sibling': (p) => {
    p.layers[0]!.witness[0]![0]! ^= 1;
  },
  'FRI authentication': (p) => {
    p.layers[1]!.hashes[0]![0]! ^= 1;
  },
  'FRI inner count': (p) => {
    p.layers.pop();
  },
  'extra FRI sibling': (p) => {
    p.layers[1]!.witness.push([0, 0, 0, 0]);
  },
  'last coefficient': (p) => {
    p.last[0]![2]! ^= 1;
  },
};
for (const [label, mutate] of Object.entries(mutations))
  test('rejects altered ' + label, () => {
    const proof = read();
    mutate(proof);
    expect(verify(air, encode(proof), config)).toBe(false);
  });

test('rejects an oversized length, bad field text and mismatched public inputs', () => {
  const bytes = reference('sheet');
  bytes.fill(255, 20, 28);
  expect(verify(air, bytes, config)).toBe(false);
  const poseidon = fixtures.find((x) => x.name === 'poseidon')!;
  const decimal = reference('poseidon');
  decimal[36] = 48;
  expect(verify(poseidon.air, decimal, poseidon.config)).toBe(false);
  const fixed = fixtures.find((x) => x.name === 'fixed')!;
  expect(verify(fixed.air, reference('fixed'), { ...fixed.config, preprocessedRoot: undefined })).toBe(
    false,
  );
  const other = new Uint8Array(32);
  expect(verify(fixed.air, reference('fixed'), { ...fixed.config, preprocessedRoot: other })).toBe(
    false,
  );
  expect(() => prove(fixed.air, fixed.trace, fixed.config, [new Uint32Array(64)])).toThrow(
    'public columns',
  );
});
test('fails closed on invalid dimensions, noncanonical inputs and unsupported parameters', () => {
  expect(() => prove(air, [], config)).toThrow();
  expect(() => prove(air, sheet.trace.slice(1), config)).toThrow();
  expect(() => prove(air, [new Uint32Array(16).fill(P), ...sheet.trace.slice(1)], config)).toThrow();
  for (const bad of [
    { logLast: 3 },
    { queries: 0 },
    { logBlowup: 0 },
    { powBits: -1 },
    { queries: NaN },
  ])
    expect(() => prove(air, sheet.trace, { ...config, ...bad })).toThrow();
});

for (const log of [2, 3, 5, 7, 10, 12])
  test('FFT, sparse lookup and interpolation at log ' + log, () => {
    const d = new Domain(log);
    const data = Uint32Array.from({ length: 2 ** log }, (_, i) => Math.imul(i + 11, 72617327) >>> 1);
    const coeffs = d.transform(data, true);
    expect(d.transform(coeffs, false)).toEqual(data);
    for (let i = 0; i < data.length; i += Math.max(1, data.length >>> 5))
      expect(at(log, i)).toEqual([d.x[i]!, d.y[i]!]);
  });

test('M31 exact multiplication agrees with the BigInt remainder', () => {
  const inputs = [0, 1, 2, 32767, 65535, 65536, 2 ** 30 - 1, 2 ** 30, 2 ** 30 + 1, P - 2, P - 1];
  let seed = 53421;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % P;
  };
  function check(a: number, b: number) {
    const v = M31.from(a).mul(M31.from(b)).value;
    if (v !== Number((BigInt(a) * BigInt(b)) % BigInt(P)))
      throw new Error('invalid product ' + a + ' * ' + b);
  }
  for (const a of inputs) for (const b of inputs) check(a, b);
  for (let i = 0; i < 100000; i++) check(next(), next());
});

test('one-block BLAKE2s agrees with noble at every supported byte length', () => {
  for (let n = 0; n <= 64; n++) {
    const block = new Block(),
      out = new Uint8Array(32),
      input = Uint8Array.from({ length: n }, (_, i) => i * 73 + 11);
    for (let i = 0; i < n; i++) block.words[i >>> 2]! |= input[i]! << ((i & 3) * 8);
    block.hash(n, out);
    expect(out).toEqual(Uint8Array.from(blake2s(input)));
  }
  for (const width of [1, 8, 15, 16, 17, 32, 33, 100]) {
    const data = Uint32Array.from({ length: width }, (_, i) => i * 371);
    const bytes = new Uint8Array(width * 4);
    data.forEach((v, i) => new DataView(bytes.buffer).setUint32(4 * i, v, true));
    expect(hashLevel(1, undefined, () => data)).toEqual(Uint8Array.from(blake2s(bytes)));
  }
});

test('proves variable traces outside the reference fixtures', () => {
  for (const log of [2, 3, 6, 8]) {
    const t = fib('additional', log, 5, { powBits: 0, queries: 9, logBlowup: 2, logLast: 0 });
    const proof = prove(t.air, t.trace, t.config);
    expect(verify(t.air, proof, t.config)).toBe(true);
    t.trace[3]![2]! ^= 1;
    expect(() => prove(t.air, t.trace, t.config)).toThrow();
  }
});

test('query sampling counts repeated draws before deduplication', () => {
  const channel = { draw_random_bytes: () => new Uint8Array(32) };
  expect([...Queries.generate(channel, 1, 15).positions]).toEqual([0]);
  expect(Queries.fromPositions([0x7fffffff], 31).length).toBe(1);
});

test('canonical circle API evaluates a nonconstant polynomial and recovers its coefficients', () => {
  const domain = CanonicCoset.new(5).circleDomain();
  const coeffs = Array.from({ length: 8 }, (_, i) => M31.from(i * i + 3));
  const poly = new CirclePoly(coeffs);
  const evals = poly.evaluate(domain);
  const recovered = evals.interpolate();
  expect(recovered.coeffs).toEqual(poly.extend(5).coeffs);
  for (let i = 0; i < 32; i++) {
    const j = Number.parseInt(i.toString(2).padStart(5, '0').split('').reverse().join(''), 2);
    expect(poly.evalAtPoint(domain.at(j))).toEqual(QM31.from(evals.values[i]!));
  }
  expect(evals).toBeInstanceOf(CircleEvaluation);
});

test('framework metadata follows the actual constraints and masks', () => {
  const c = WideFibonacciComponent.create(6, 100).getComponent();
  expect(c.nConstraints()).toBe(98);
  expect(c.traceLogDegreeBounds().get(1)).toEqual(new Array(100).fill(6));
});
