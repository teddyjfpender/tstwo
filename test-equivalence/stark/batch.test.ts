import type { Row } from '../../packages/core/src/stark';
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mixed, state, gkrInputs } from './batches';
import {
  proveBatch,
  verifyBatch,
  verifyBatchOrThrow,
  proveGkr,
  decodeGkr,
  verifyGkr,
  verifyGkrOrThrow,
  traceCommitment,
  QM31,
  Mle,
  P,
  type Air,
} from '../../packages/core/index';
const ref = (file: string) => readFileSync(new URL('vectors/' + file, import.meta.url));
for (const [name, create] of [
  ['mixed', mixed],
  ['state', state],
] as const) {
  test(name + ' matches the pinned Rust commitments, openings and FRI', () => {
    const { airs, trace, config } = create(),
      batch = proveBatch(airs, trace, config);
    const rust = ref(name + '.bin');
    expect(rust.equals(batch.proof)).toBe(true);
    const opts = { ...config, traceRoot: traceCommitment(trace, config.logBlowup) };
    verifyBatchOrThrow(airs, { ...batch, proof: rust }, opts);
    expect(verifyBatch([...airs].reverse(), batch, opts)).toBe(false);
    expect(verifyBatch(airs, batch, { ...opts, traceRoot: new Uint8Array(32) })).toBe(false);
    for (const i of [90, rust.length >>> 1, rust.length - 18]) {
      const proof = rust.slice();
      const changed = Uint8Array.from(proof);
      changed[i]! ^= 1;
      expect(verifyBatch(airs, { ...batch, proof: changed }, opts)).toBe(false);
    }
  });
}
test('lookup claims bind both endpoints and the per-component sums', () => {
  const { airs, trace, config } = state(),
    batch = proveBatch(airs, trace, config);
  const claims = ref('state.claims');
  expect(batch.claimedSums.flat()).toEqual(
    Array.from({ length: 8 }, (_, i) => claims.readUInt32LE(i * 4)),
  );
  expect(verifyBatch(airs, batch, { ...config, publicLookups: [] })).toBe(false);
  batch.claimedSums.reverse();
  expect(verifyBatch(airs, batch, config)).toBe(false);
  trace[0]![1]!++;
  expect(() => proveBatch(airs, trace, config)).toThrow();
});
test('three fractions accumulate across columns, shared preprocessing and cyclic rows', () => {
  const config = { powBits: 0, logBlowup: 1, queries: 10, logLast: 0 };
  const fixed = Uint32Array.from({ length: 64 }, (_, i) => i);
  const air: Air = {
    logSize: () => 6,
    maxConstraintLogDegreeBound: () => 7,
    evaluate(r) {
      const x = r.nextTraceMask(),
        y = r.preprocessed('seq');
      r.addConstraint(x.sub(y));
      r.addRelation('t', [x], r.constant(1));
      r.addRelation('t', [y], r.constant(2));
      r.addRelation('t', [x], r.constant(P - 3));
    },
  };
  const opts = { ...config, preprocessedRoot: traceCommitment([fixed], 1) };
  const batch = proveBatch([air, air], [fixed, fixed], opts, [fixed]);
  verifyBatchOrThrow([air, air], batch, opts);
});
test('GKR GrandProduct, generic, singles and multiplicities match Rust and bind MLE inputs', () => {
  const inputs = gkrInputs(),
    rust = ref('gkr.bin');
  expect(rust.equals(proveGkr(inputs))).toBe(true);
  const expected = decodeGkr(rust, inputs).outputClaimsByInstance;
  verifyGkrOrThrow(inputs, rust, expected);
  const bad = Uint8Array.from(rust);
  bad[103]! ^= 1;
  for (const changed of [bad, rust.subarray(0, -1), Buffer.concat([rust, Buffer.of(0)])])
    expect(verifyGkr(inputs, changed, expected)).toBe(false);
  expect(verifyGkr(inputs, rust, expected.slice(1))).toBe(false);
  inputs[0] = { type: 'GrandProduct', data: new Mle(Array(32).fill(QM31.one())) };
  expect(verifyGkr(inputs, rust, expected)).toBe(false);
});

test('constant and unshifted AIR instructions work across different component heights', () => {
  const airs: Air[] = [8, 6].map((log) => ({
    logSize: () => log,
    maxConstraintLogDegreeBound: () => log + 1,
    evaluate(row) {
      const x = row.nextTraceMask(),
        shifted = row.nextTraceMask();
      row.addConstraint(x.add(row.constant(22)).sub(shifted));
    },
  }));
  const trace = airs.flatMap((air) => {
    const x = Uint32Array.from({ length: 2 ** air.logSize() }, (_, i) => i);
    return [x, Uint32Array.from(x, (v) => v + 22)];
  });
  const config = { logLast: 0, logBlowup: 2, queries: 16, powBits: 0 };
  const batch = proveBatch(airs, trace, config);
  verifyBatchOrThrow(airs, batch, config);
  trace[1]![120]!++;
  expect(() => proveBatch(airs, trace, config)).toThrow('AIR constraints not satisfied');
});

test('component constraints cannot capture registers from a different AIR', () => {
  let foreign: ReturnType<Row['nextTraceMask']>;
  const component = (read: boolean): Air => ({
    logSize: () => 5,
    maxConstraintLogDegreeBound: () => 6,
    evaluate(row) {
      const x = row.nextTraceMask();
      if (!read) foreign = x;
      row.addConstraint(foreign);
    },
  });
  expect(() =>
    proveBatch([component(false), component(true)], [new Uint32Array(32), new Uint32Array(32)], {
      logLast: 0,
      logBlowup: 2,
      queries: 16,
      powBits: 0,
    }),
  ).toThrow('unrelated AIR expressions');
});

test('GKR accepts columns with independent field constructors', () => {
  const inputs = gkrInputs(),
    expected = ref('gkr.bin');
  const foreign = (v: QM31) => ({ c0: v.c0, c1: v.c1 }) as QM31;
  const layer = inputs[3]!;
  if (layer.type !== 'LogUpMultiplicities') throw Error('expected multiplicities');
  layer.denominators = new Mle(layer.denominators.intoEvals().map(foreign));
  layer.numerators = new Mle(layer.numerators.intoEvals().map((v) => ({ value: v.value }) as typeof v));
  expect(expected.equals(proveGkr(inputs))).toBe(true);
  verifyGkrOrThrow(inputs, expected, decodeGkr(expected, inputs).outputClaimsByInstance);
  layer.numerators.set(0, { value: P } as ReturnType<typeof layer.numerators.at>);
  expect(() => proveGkr(inputs)).toThrow('noncanonical M31 evaluation');
});
