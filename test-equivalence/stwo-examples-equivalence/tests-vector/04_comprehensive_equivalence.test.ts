import { prove, verify } from '../../../packages/core/src/stark';
import { options } from '../typescript-examples/03_committing_to_the_trace_polynomials';
import { describe, test, expect } from 'bun:test';
import { constraintsOverTracePolynomial } from '../typescript-examples/04_constraints_over_trace_polynomial';
import type { TableConfig } from '../typescript-examples/04_constraints_over_trace_polynomial';
import comprehensiveRustVectors from './comprehensive_rust_test_vectors.json';

describe('04_constraints_over_trace_polynomial: Comprehensive Rust-TypeScript Equivalence', () => {
  const rustExample = comprehensiveRustVectors['04_constraints_over_trace_polynomial'];

  if (!rustExample) {
    throw new Error('Rust example data not found in test vectors');
  }

  const config: TableConfig = {
    col1_val0: rustExample.input.col1_val0,
    col1_val1: rustExample.input.col1_val1,
    col2_val0: rustExample.input.col2_val0,
    col2_val1: rustExample.input.col2_val1,
  };

  const result = constraintsOverTracePolynomial(config);
  const expected = rustExample.output;

  test('matches every Rust trace evaluation', () => {
    expect(result.numRows).toBe(expected.num_rows);
    expect(result.logNumRows).toBe(expected.log_num_rows);
    expect(result.domain.logSize()).toBe(expected.domain.log_size);
    expect(result.domain.size()).toBe(expected.domain.size);
    expect(result.trace).toHaveLength(expected.trace.length);
    result.trace.forEach((poly, i) => {
      const reference = expected.trace.polynomials[i]!;
      expect(poly.domain.logSize()).toBe(reference.domain.log_size);
      expect(poly.domain.size()).toBe(reference.domain.size);
      expect(poly.values.map((v) => v.value)).toEqual(reference.values);
      expect(Array.from(result.columns[i]!)).toEqual(reference.values);
    });
  });

  test('matches the pinned PCS parameters and twiddle sizes', () => {
    const fri = result.config.friConfig;
    expect(fri.log_blowup_factor).toBe(expected.config.log_blowup_factor);
    expect(fri.log_last_layer_degree_bound).toBe(expected.config.log_last_layer_degree_bound);
    expect(fri.n_queries).toBe(expected.config.n_queries);
    expect(fri.security_bits()).toBe(expected.config.security_bits);
    expect(result.config.powBits).toBe(expected.pcs_config.pow_bits);
    expect(result.config.securityBits()).toBe(expected.pcs_config.security_bits);
    expect(result.twidleDomainLogSize).toBe(expected.twiddle_domain_log_size);
    expect(result.twidleDomainSize).toBe(expected.twiddle_domain_size);
  });
  test('evaluates the relation on every row and proves the configured inputs', () => {
    const [a, b, c] = result.columns;
    expect(result.expectedCol3Values).toEqual(
      Object.values(expected.constraint_evaluation.expected_col3_values),
    );
    for (let i = 0; i < result.numRows; i++) expect(c![i]).toBe(a![i]! * (b![i]! + 1));
    const proof = prove(result.component, result.columns, options);
    expect(verify(result.component, proof, { ...options, traceRoot: result.traceRoot })).toBe(true);
  });
});
