import type { M31 as BaseField } from '../../../fields/m31';
import type { QM31 as SecureField } from '../../../fields/qm31';
import { type Mle, SecureMle as CpuMleMultivariatePolyOracle } from '../../../lookups/mle';

export { CpuMleMultivariatePolyOracle };

export class CpuMleOpsBaseField {
  static fixFirstVariable(mle: Mle<BaseField>, assignment: SecureField) {
    return mle.fixFirstVariable(assignment);
  }
}

export class CpuMleOpsSecureField {
  static fixFirstVariable(mle: Mle<SecureField>, assignment: SecureField) {
    return mle.fixFirstVariable(assignment);
  }
}

export class CpuMleOps {
  /** Fix first variable for BaseField MLE. */
  static fixFirstVariableBaseField = CpuMleOpsBaseField.fixFirstVariable;

  /** Fix first variable for SecureField MLE. */
  static fixFirstVariableSecureField = CpuMleOpsSecureField.fixFirstVariable;

  static createMultivariatePolyOracle(evals: SecureField[]): CpuMleMultivariatePolyOracle {
    return new CpuMleMultivariatePolyOracle(evals);
  }
}
