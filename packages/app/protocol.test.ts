import { expect, test } from 'bun:test';
import { checkRequest, hardwareLabel, proofDigestCheck, transfers } from './protocol';

test('check every pinned proof and compare repeated generated proofs to the first replay', () => {
  const proof = { bytes: 100, sha256: 'a'.repeat(64) };
  const pinned = proofDigestCheck(proof);
  const generated = proofDigestCheck(undefined);
  for (const altered of [{ ...proof, bytes: 101 }, { ...proof, sha256: 'b'.repeat(64) }])
    expect(() => pinned(altered)).toThrow('pinned Rust reference');
  pinned({ ...proof });
  generated(proof);
  generated({ ...proof });
  expect(() => generated({ ...proof, sha256: 'b'.repeat(64) })).toThrow('changed across runs');
  expect(() => generated({ ...proof, bytes: 101 })).toThrow('changed across runs');
});

test('the benchmark rejects mislabeled lane counts and invalid run counts', () => {
  const request = { id: 'bitwise', backend: 'simd', lanes: 1, runs: 2 } as const;
  checkRequest(request);
  checkRequest({ ...request, backend: 'parallel', lanes: 2 });
  checkRequest({ ...request, backend: 'webgpu', lanes: 8 });
  expect(() => checkRequest({ ...request, lanes: 2 })).toThrow('lane count');
  expect(() => checkRequest({ ...request, backend: 'parallel' })).toThrow('lane count');
  for (const runs of [0, 1.5, NaN]) expect(() => checkRequest({ ...request, runs })).toThrow('request');
});

test('WebGPU comparisons require confirmed hardware', () => {
  const info = { vendor: 'apple', architecture: 'metal-3', description: '' };
  expect(hardwareLabel({ info, isFallbackAdapter: false })).toBe('apple metal-3');
  expect(() => hardwareLabel({ info })).toThrow('hardware');
  expect(() => hardwareLabel({ info: { ...info, isFallbackAdapter: true } })).toThrow('hardware');
  for (const description of ['SwiftShader', 'llvmpipe', 'lavapipe', 'software'])
    expect(() => hardwareLabel({ info: { ...info, description, isFallbackAdapter: false } })).toThrow('hardware');
});

test('a warm run reports proof-local transfers and rejects a backend change', () => {
  const before = { trees: 3, transforms: 10, failures: 0, uploadBytes: 300, readBytes: 200 };
  const after = { trees: 6, transforms: 20, failures: 0, uploadBytes: 375, readBytes: 400 };
  expect(transfers('webgpu', before, after)).toEqual({ upload: 75, readback: 200 });
  expect(transfers('parallel', before, before)).toEqual({ upload: 0, readback: 0 });
  expect(() => transfers('webgpu', before, before)).toThrow('requested');
  expect(() => transfers('webgpu', before, { ...after, failures: 1 })).toThrow('failed');
  expect(() => transfers('simd', before, after)).toThrow('Unexpected');
});
