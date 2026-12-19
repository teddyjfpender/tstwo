import { prove, verifyOrThrow } from '../../../packages/core/src/stark';
import { DEFAULT_TABLE_CONFIG } from './02_from_spreadsheet_to_trace_polynomials';
import { options } from './03_committing_to_the_trace_polynomials';
import { constraintsOverTracePolynomial } from './04_constraints_over_trace_polynomial';
export { DEFAULT_TABLE_CONFIG, type TableConfig } from './02_from_spreadsheet_to_trace_polynomials';

export function provingAnAir(input = DEFAULT_TABLE_CONFIG) {
  const sheet = constraintsOverTracePolynomial(input);
  const config = { ...options, traceRoot: sheet.traceRoot };
  const proof = prove(sheet.component, sheet.columns, config);
  verifyOrThrow(sheet.component, proof, config);
  return { ...sheet, proof, options: config };
}

if (import.meta.main) console.log('Verified spreadsheet proof (%d bytes)', provingAnAir().proof.length);
