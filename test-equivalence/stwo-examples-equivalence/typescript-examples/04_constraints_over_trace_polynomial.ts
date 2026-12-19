import { BaseColumn } from '../../../packages/core/src/backend/simd/column';
import { CircleEvaluation } from '../../../packages/core/src/poly/circle/evaluation';
import type { Air } from '../../../packages/core/src/stark';
import {
  DEFAULT_TABLE_CONFIG,
  fromSpreadsheetToTracePolynomials,
} from './02_from_spreadsheet_to_trace_polynomials';
import { commitColumns } from './03_committing_to_the_trace_polynomials';
export { DEFAULT_TABLE_CONFIG, type TableConfig } from './02_from_spreadsheet_to_trace_polynomials';

export function constraintsOverTracePolynomial(input = DEFAULT_TABLE_CONFIG) {
  const table = fromSpreadsheetToTracePolynomials(input);
  const { numRows, logNumRows, col1, col2, domain } = table;
  const col3 = BaseColumn.fromCpu(
    Array.from({ length: numRows }, (_, i) => col1.at(i).mul(col2.at(i)).add(col1.at(i))),
  );
  const trace = [...table.trace, new CircleEvaluation(domain, col3.toCpu())];
  const columns = trace.map((t) => Uint32Array.from(t.values, (v) => v.value));
  const component: Air = {
    logSize: () => logNumRows,
    maxConstraintLogDegreeBound: () => logNumRows + 1,
    evaluate(row) {
      const a = row.nextTraceMask(),
        b = row.nextTraceMask(),
        c = row.nextTraceMask();
      row.addConstraint(a.mul(b).add(a).sub(c));
    },
  };
  return {
    ...table,
    ...commitColumns(columns, logNumRows),
    col3,
    trace,
    columns,
    component,
    expectedCol3Values: [col3.at(0).value, col3.at(1).value],
  };
}
