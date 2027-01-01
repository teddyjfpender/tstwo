import { expect, test } from 'bun:test';
import { checkCairoExecution } from '@tstwo/cairo';
import * as browser from '@tstwo/cairo/browser';
import * as core from '@tstwo/core';
import * as compact from '@tstwo/core/compact';
import * as protocol from '@tstwo/core/protocol';
import * as verifier from '@tstwo/core/verify';

test('Cairo and core entry points share a single kernel registry and verifier', () => {
  // A duplicate core instance can silently leave the prover running scalar
  // code after the application installs SIMD kernels.
  expect(browser.enableProverKernels).toBe(core.enableProverKernels);
  expect(protocol.enableProverKernels).toBe(core.enableProverKernels);
  expect(browser.enableParallelKernels).toBe(compact.enableParallelKernels);
  expect(browser.disableProverKernels).toBe(core.disableProverKernels);
  expect(browser.checkCairoExecution).toBe(checkCairoExecution);
  expect(verifier.verifyOrThrow).toBe(core.verifyOrThrow);
  expect(verifier.verifyBatchOrThrow).toBe(compact.verifyBatchOrThrow);
  expect('createProver' in verifier).toBe(false);
});

test('the compact prover excludes GKR and frontend internals', () => {
  expect(compact.prove).toBe(core.prove);
  expect(compact.createProver).toBe(core.createProver);
  expect('proveGkr' in compact).toBe(false);
  expect('layoutPlan' in compact).toBe(false);
  expect('verifyOpenings' in core).toBe(false);
});
