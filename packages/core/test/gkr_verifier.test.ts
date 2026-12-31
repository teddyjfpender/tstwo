import { EqEvals, GkrMultivariatePolyOracle, Layer, proveBatch, correctSumAsPolyInFirstVariable } from '../src/lookups/gkr_prover';
import { Fraction, UnivariatePoly, eq, lift } from '../src/lookups/utils';
import { describe, test, expect } from 'vitest';
import { partiallyVerifyBatch, Gate, GkrBatchProof, GkrArtifact, GkrMask, GkrError, GkrErrorType } from '../src/lookups/gkr_verifier';
import { QM31 as SecureField } from '../src/fields/qm31';
import { M31 as BaseField } from '../src/fields/m31';
import { SumcheckProof, partiallyVerify, proveBatch as sumcheck } from '../src/lookups/sumcheck';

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

  test('gate model distinguishes dimensions, masks and sum-check errors', () => {
    const one = SecureField.one(), zero = SecureField.zero();
    const layer: GkrLayer = { type: 'GrandProduct', data: new Mle([one, one]) };
    const [proof] = proveBatch(Blake2sChannel.create(), [layer]);
    const verify = (gates = [Gate.GrandProduct], p = proof) =>
      partiallyVerifyBatch(gates, p, Blake2sChannel.create());
    expect(verify().claimsToVerifyByInstance).toEqual([[one]]);
    expect(() => verify([])).toThrow('given 0');
    expect(() => verify([Gate.LogUp])).toThrow('mask in layer 0');
    expect(() => Reflect.apply(verify, null, [['unknown']])).toThrow('Unknown gate');
    expect(() => verify(undefined, new GkrBatchProof([], [[]], [[one]]))).toThrow('claims');
    expect(() => verify(undefined, new GkrBatchProof([], [[GkrMask.new([])]], [[one]]))).toThrow('invalid');
    expect(() => verify(undefined, new GkrBatchProof(proof.sumcheckProofs, [[GkrMask.new([])]], [[one]]))).toThrow('mask in layer 0');
    expect(() => verify(undefined, new GkrBatchProof(proof.sumcheckProofs, proof.layerMasksByInstance, [[zero]]))).toThrow('circuit check');
    const high = new UnivariatePoly([zero, zero, zero, zero, one]);
    const round = new SumcheckProof([high]);
    expect(() => partiallyVerify(one, round, Blake2sChannel.create())).toThrow('too high');
    expect(() => verify(undefined, new GkrBatchProof([round], proof.layerMasksByInstance, [[one]]))).toThrow('sum-check');
    const oracle = { nVariables: () => 1, sumAsPolyInFirstVariable: () => high, fixFirstVariable() { return this; } };
    for (const claim of [one, zero])
      expect(() => sumcheck([claim], [oracle], one, Blake2sChannel.create())).toThrow(
        claim.isZero() ? 'polynomial check' : 'degree too high');
  });

  test('base multiplicities and secure numerators yield the same two-row mask', () => {
    const one = SecureField.one(), zero = SecureField.zero();
    const denominators = new Mle([one, one]);
    const oracle = (layer: GkrLayer) => new GkrMultivariatePolyOracle(EqEvals.generate([]), Layer.toCpu(layer), one, one);
    for (const o of [
      oracle({ type: 'LogUpGeneric', numerators: new Mle([zero, one]), denominators }),
      oracle({ type: 'LogUpMultiplicities', numerators: new Mle([BaseField.zero(), BaseField.one()]), denominators }),
      oracle({ type: 'LogUpSingles', denominators }),
    ]) {
      expect(o.fixFirstVariable(one)).toBe(o);
      expect(o.tryIntoMask().columns()).toEqual([[o.inputLayer.type === 'LogUpSingles' ? one : zero, one], [one, one]]);
    }
    const short = new Mle([one]);
    expect(() => oracle({ type: "LogUpMultiplicities", numerators: new Mle([BaseField.one()]), denominators }).tryIntoMask()).toThrow("multiplicities");
    expect(() => Reflect.apply(Layer.nextLayer, Layer, [{ type: "LogUpGeneric", numerators: { at: () => 1 }, denominators }])).toThrow("Unsupported field");
    expect(() => oracle({ type: 'LogUpGeneric', numerators: short, denominators }).tryIntoMask()).toThrow('evaluations');
    expect(() => oracle({ type: 'GrandProduct', data: new Mle([one, one, one, one]) }).fixFirstVariable(one)).toThrow('y vector');
    expect(() => proveBatch(Blake2sChannel.create(), [{type:'GrandProduct', data:short}])).toThrow('at least two');
    expect(() => correctSumAsPolyInFirstVariable(one, one, one, [zero], -1)).toThrow("Invalid index");
  });

  test('generic field identity and normalized zero polynomial contracts', () => {
    const zero = Object.defineProperty(BaseField.from(0), 'constructor', { value: Object });
    expect(eq([zero], [BaseField.one()]).isZero()).toBe(true);
    expect(() => eq([zero], [zero])).toThrow('field one');
    const p = new UnivariatePoly([zero]);
    expect(() => p.mul(p)).toThrow('field element');
    expect(() => lift(0)).toThrow('supports');
    expect(() => new Fraction(0, 1).isZero()).toThrow('requires');
    expect(() => Fraction.zeroBaseField().addSecureField(Fraction.zeroSecureField())).toThrow('requires');
  });

  test('GkrError types', () => {
    expect(Reflect.construct(GkrError, ["unknown"])).toHaveProperty("message", "Unknown GKR error: unknown");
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