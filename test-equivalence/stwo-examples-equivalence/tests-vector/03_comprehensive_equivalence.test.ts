import { traceCommitment } from '../../../packages/core/src/stark';
import { describe, test, expect } from 'bun:test';
import { committingToTheTracePolynomials } from '../typescript-examples/03_committing_to_the_trace_polynomials';
import type { TableConfig } from '../typescript-examples/03_committing_to_the_trace_polynomials';
import comprehensiveRustVectors from './comprehensive_rust_test_vectors.json';

describe('03_committing_to_the_trace_polynomials: Comprehensive Rust-TypeScript Equivalence', () => {
  const rustExample = comprehensiveRustVectors['03_committing_to_the_trace_polynomials'];

  if (!rustExample) {
    throw new Error('Rust example data not found in test vectors');
  }

  const config: TableConfig = {
    col1_val0: rustExample.input.col1_val0,
    col1_val1: rustExample.input.col1_val1,
    col2_val0: rustExample.input.col2_val0,
    col2_val1: rustExample.input.col2_val1,
  };

  const result = committingToTheTracePolynomials(config);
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
  test('binds even the last trace row and the order of columns', () => {
    const [a, b] = result.columns;
    const digest = traceCommitment([b!, a!], 1);
    expect(digest).not.toEqual(result.traceRoot);
    const changed = a!.slice();
    changed[changed.length - 1] = 1;
    expect(traceCommitment([changed, b!], 1)).not.toEqual(result.traceRoot);
  });
});
