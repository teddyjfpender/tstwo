import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Blake2sChannel } from '../../packages/core/src/channel/blake2';
import { P } from '../../packages/core/src/fields/m31';
import { disableProverKernels, enableProverKernels, usingKernels } from '../../packages/core/src/stark/accelerator';
import { compile, type Air } from '../../packages/core/src/stark/air';
import { drawRelations, interaction } from '../../packages/core/src/stark/logup';
import { one, zero } from '../../packages/core/src/stark/math';
import { packedAir } from '../../packages/core/src/stark/packed-air';
import { proveBatch, verifyBatchOrThrow } from '../../packages/core/src/stark';

function scalar<T>(run: () => T): T {
  const wasm = readFileSync(new URL('../../kernels/target/stwo.wasm', import.meta.url));
  disableProverKernels();
  try {
    return run();
  } finally {
    enableProverKernels(wasm);
  }
}

const kernels = test.skipIf(!usingKernels());

kernels('packed constraints and LogUp preserve proof bytes across batch shapes and cosets', () => {
  for (const step of [1, 2] as const) {
    const airs: Air[] = [4, 9].map(log => ({
      logSize: () => log,
      maxConstraintLogDegreeBound: () => log + 2,
      lookupBatchSize: step,
      evaluate(row) {
        const x = row.nextTraceMask(), y = row.nextTraceMask();
        row.addConstraint(x.square().sub(y));
        row.addConstraint(x.sub(x).mul(y));
        // Odd arity exercises the unmatched final term after a pair.
        for (const weight of [1, 2, P - 3])
          row.addRelation('tuple', [x.add(row.constant(9)), y], row.constant(weight));
      },
    }));
    const trace = airs.flatMap(air => {
      const x = Uint32Array.from({ length: 2 ** air.logSize() }, (_, i) => P - 1 - i);
      return [x, Uint32Array.from(x, (_, i) => (i + 1) ** 2)];
    });
    const config = { logLast: 0, logBlowup: 1, queries: 9, powBits: 0 };
    const expected = scalar(() => proveBatch(airs, trace, config));
    const batch = proveBatch(airs, trace, config);
    expect(batch).toEqual(expected);
    verifyBatchOrThrow(airs, batch, config);
    trace[3]![63]!++;
    expect(() => proveBatch(airs, trace, config)).toThrow('AIR constraints not satisfied');
  }
});

kernels('packed interaction handles multiple tiles and clears a failed inversion before reuse', () => {
  const p = compile({
    logSize: () => 15,
    maxConstraintLogDegreeBound: () => 16,
    evaluate(row) {
      const x = row.nextTraceMask();
      row.addRelation('a', [x], row.constant(1));
      row.addRelation('b', [x], x);
      row.addRelation('c', [x], row.constant(P - 1));
    },
  });
  const elements = drawRelations(Blake2sChannel.create(), [p]);
  const columns = [Uint32Array.from({ length: 32768 }, (_, i) => i + 1)];
  const expected = scalar(() => interaction(p, elements, columns));
  const original = elements.get('b')!;
  elements.set('b', { z: [16385, 0, 0, 0], powers: [one] });
  expect(() => interaction(p, elements, columns)).toThrow('zero lookup denominator');
  elements.set('b', original);
  expect(interaction(p, elements, columns)).toEqual(expected);
  elements.set('b', { z: zero, powers: [] });
  expect(() => interaction(p, elements, columns)).toThrow('arity');
});

test('shifted trace masks retain the general evaluator', () => {
  const p = compile({
    logSize: () => 7,
    maxConstraintLogDegreeBound: () => 8,
    evaluate(row) {
      const [x, y] = row.nextMask([0, -1]);
      row.addRelation('prev', [x!, y!], row.constant(1));
    },
  });
  expect(packedAir(p, new Map(), [new Uint32Array(128)], [])).toBe(false);
});

kernels('large constraint-only AIRs tile across cosets without an interaction column', () => {
  const air: Air = {
    logSize: () => 13,
    maxConstraintLogDegreeBound: () => 15,
    evaluate(row) {
      const x = row.nextTraceMask(), y = row.nextTraceMask();
      row.addConstraint(x.square().sub(y));
      row.addConstraint(y.mul(x).sub(row.nextTraceMask()));
    },
  };
  const x = Uint32Array.from({ length: 8192 }, (_, i) => i % 1000);
  const trace = [x, x.map(i => i * i), x.map(i => i ** 3)];
  const config = { logLast: 1, logBlowup: 1, queries: 9, powBits: 0 };
  const expected = scalar(() => proveBatch([air], trace, config));
  const batch = proveBatch([air], trace, config);
  expect(batch).toEqual(expected);
  verifyBatchOrThrow([air], batch, config);
});
