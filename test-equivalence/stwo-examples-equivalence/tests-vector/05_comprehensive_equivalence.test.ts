import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { provingAnAir } from '../typescript-examples/05_proving_an_air';
import { verify } from '../../../packages/core/src/stark';

describe('Stwo Book proof interoperability', () => {
  const result = provingAnAir();
  const rust = new Uint8Array(readFileSync(new URL('../../stark/vectors/sheet.bin', import.meta.url)));
  test('matches the complete pinned Rust proof', () => {
    expect(result.columns.map((c) => Array.from(c.slice(0, 2)))).toEqual([
      [1, 7],
      [5, 11],
      [6, 84],
    ]);
    expect(result.proof).toEqual(rust);
    expect(verify(result.component, rust, result.options)).toBe(true);
  });
  test('checks the size mix and the statement', () => {
    expect(verify(result.component, rust, { ...result.options, mixLogSize: false })).toBe(false);
    const other = provingAnAir({ col1_val0: 8, col1_val1: 9, col2_val0: 3, col2_val1: 5 });
    expect(other.proof).not.toEqual(rust);
    expect(verify(other.component, rust, other.options)).toBe(false);
  });
});

import vectors from './comprehensive_rust_test_vectors.json';
import { traceCommitment } from '../../../packages/core/index';

for (const [name, { input, output }] of Object.entries(vectors)) {
  test(name + ' agrees with the Rust trace', () => {
    const { columns, options, component } = provingAnAir(input);
    expect(output.num_rows).toBe(columns[0]!.length);
    expect(output.log_num_rows).toBe(component.logSize());
    for (const [i, poly] of output.trace.polynomials.entries()) {
      expect(Array.from(columns[i]!)).toEqual(poly.values);
    }
    if (!('twiddle_domain_log_size' in output)) return;
    expect(options.logBlowup).toBe(output.config.log_blowup_factor);
    expect(options.logLast).toBe(output.config.log_last_layer_degree_bound);
    expect(options.queries).toBe(output.config.n_queries);
    expect(options.powBits).toBe(output.pcs_config.pow_bits);
    expect(component.maxConstraintLogDegreeBound() + options.logBlowup).toBe(output.twiddle_domain_log_size);
    const [a, b] = columns;
    const root = traceCommitment([a!, b!], options.logBlowup);
    expect(traceCommitment([b!, a!], options.logBlowup)).not.toEqual(root);
    const changed = a!.slice();
    changed[changed.length - 1] = 1;
    expect(traceCommitment([changed, b!], options.logBlowup)).not.toEqual(root);
  });
}
