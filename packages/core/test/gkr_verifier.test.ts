import { describe, test, expect } from 'vitest';
import { partiallyVerifyBatch, Gate, GkrBatchProof, GkrArtifact, GkrMask, GkrError, GkrErrorType } from '../src/lookups/gkr_verifier';
import { QM31 as SecureField } from '../src/fields/qm31';
import { M31 as BaseField } from '../src/fields/m31';
import type { SumcheckProof } from '../src/lookups/sumcheck';

import { Blake2sChannel } from '../src/channel';
import { Mle, proveGkr, verifyGkr, verifyGkrOrThrow, type GkrLayer } from '../index';

describe('GKR Verifier', () => {
  test('mixed-size products match direct multiplication in the field', () => {
    const inputs: GkrLayer[] = [];
    const outputs = [8, 4, 16].map(n => {
      const data = Array.from({ length: n }, (_, i) => SecureField.from(BaseField.from(i + 2)));
      inputs.push({ type: 'GrandProduct', data: new Mle(data) });
      return [data.reduce((a, b) => a.mul(b))];
    });
    const bytes = proveGkr(inputs);
    expect(verifyGkr(inputs, bytes, outputs)).toBe(true);
    expect(() => verifyGkrOrThrow(inputs, bytes, outputs.slice().reverse())).toThrow('output mismatch');
  });

  test('GkrMask basic functionality', () => {
    const columns: Array<[SecureField, SecureField]> = [
      [SecureField.from(BaseField.from(1)), SecureField.from(BaseField.from(2))],
      [SecureField.from(BaseField.from(3)), SecureField.from(BaseField.from(4))],
    ];
    
    const mask = GkrMask.new(columns);
    
    expect(mask.columns()).toHaveLength(2);
    expect(mask.columns()).toEqual(columns);
    
    const [row0, row1] = mask.toRows();
    expect(row0).toEqual([SecureField.from(BaseField.from(1)), SecureField.from(BaseField.from(3))]);
    expect(row1).toEqual([SecureField.from(BaseField.from(2)), SecureField.from(BaseField.from(4))]);
    
    // Test reduceAtPoint
    const point = SecureField.from(BaseField.from(5));
    const reduced = mask.reduceAtPoint(point);
    expect(reduced).toHaveLength(2);
  });

  test('Gate evaluation', () => {
    // Test GrandProduct gate
    const grandProductMask = GkrMask.new([
      [SecureField.from(BaseField.from(2)), SecureField.from(BaseField.from(3))],
    ]);
    
    // TODO: Test evaluateGate function when it's exported or accessible
    // For now, we can test that the mask creation works
    expect(grandProductMask.columns()).toHaveLength(1);
    
    // Test LogUp gate requirements (2 columns)
    const logUpMask = GkrMask.new([
      [SecureField.from(BaseField.from(1)), SecureField.from(BaseField.from(2))],
      [SecureField.from(BaseField.from(3)), SecureField.from(BaseField.from(4))],
    ]);
    
    expect(logUpMask.columns()).toHaveLength(2);
  });

  test('GkrError types', () => {
    const malformedError = new GkrError(GkrErrorType.MalformedProof);
    expect(malformedError.type).toBe(GkrErrorType.MalformedProof);
    expect(malformedError.message).toBe('proof data is invalid');
    
    const mismatchError = new GkrError(GkrErrorType.NumInstancesMismatch, {
      given: 2,
      proof: 3,
    });
    expect(mismatchError.type).toBe(GkrErrorType.NumInstancesMismatch);
    expect(mismatchError.message).toContain('given 2');
    expect(mismatchError.message).toContain('proof expects 3');
  });

  test('partiallyVerifyBatch error handling', () => {
    // Test malformed proof with mismatched array lengths
    const malformedProof = new GkrBatchProof(
      [], // empty sumcheck proofs
      [[]], // one mask array
      [[], []], // two output claims arrays
    );
    
    expect(() => {
      partiallyVerifyBatch([Gate.GrandProduct], malformedProof, Blake2sChannel.create());
    }).toThrow(GkrError);
  });

  test('GkrBatchProof construction', () => {
    const sumcheckProofs: SumcheckProof[] = [];
    const layerMasksByInstance: GkrMask[][] = [[]];
    const outputClaimsByInstance: SecureField[][] = [[]];
    
    const proof = new GkrBatchProof(
      sumcheckProofs,
      layerMasksByInstance,
      outputClaimsByInstance
    );
    
    expect(proof.sumcheckProofs).toBe(sumcheckProofs);
    expect(proof.layerMasksByInstance).toBe(layerMasksByInstance);
    expect(proof.outputClaimsByInstance).toBe(outputClaimsByInstance);
  });

  test('GkrArtifact construction', () => {
    const oodPoint = [SecureField.from(BaseField.from(1)), SecureField.from(BaseField.from(2))];
    const claimsToVerifyByInstance = [[SecureField.from(BaseField.from(3))], [SecureField.from(BaseField.from(4))]];
    const nVariablesByInstance = [5, 7];
    
    const artifact = new GkrArtifact(
      oodPoint,
      claimsToVerifyByInstance,
      nVariablesByInstance
    );
    
    expect(artifact.oodPoint).toBe(oodPoint);
    expect(artifact.claimsToVerifyByInstance).toBe(claimsToVerifyByInstance);
    expect(artifact.nVariablesByInstance).toBe(nVariablesByInstance);
  });
}); 