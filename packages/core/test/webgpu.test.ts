import { test, expect } from 'bun:test';
import { createProver, prove } from '../index';
import { WideFibonacciEval } from '../src/examples/fibonacci';

test('async prover preserves CPU bytes, validates inputs and releases resources', async () => {
  const air = WideFibonacciEval.create(4, 4);
  const trace = Array.from({ length: 4 }, () => new Uint32Array(16));
  const config = { powBits: 0, logLast: 0, logBlowup: 1, queries: 3 };
  const prover = await createProver();
  expect(await prover.prove(air, trace, config)).toEqual(prove(air, trace, config));
  await expect(prover.prove(air, [], config)).rejects.toThrow();
  prover.close();
  await expect(prover.prove(air, trace, config)).rejects.toThrow('closed');
  await expect(createProver({ threshold: -1 })).rejects.toThrow('threshold');
});
