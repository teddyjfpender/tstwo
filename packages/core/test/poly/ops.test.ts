import { describe, it, expect } from "vitest";
import { interpolateColumnsDefault, evaluatePolynomialsDefault } from "../../src/poly/circle/ops";
import { TwiddleTree } from "../../src/poly/twiddles";
import { M31 } from "../../src/fields/m31";
import { CanonicCoset } from "../../src/poly/circle/canonic";
import { CirclePoly } from "../../src/poly/circle/poly";
import { CircleEvaluation, type DefaultColumnOps } from "../../src/poly/circle/evaluation";

describe("PolyOps defaults", () => {
  const coset = CanonicCoset.new(3);
  const twiddles = new TwiddleTree<DefaultColumnOps<M31>, null>(coset.halfCoset(), null, null);
  const polys = [[1, 2, 3, 4], [4, 3, 2, 1]].map(coeffs =>
    new CirclePoly<DefaultColumnOps<M31>>(coeffs.map(v => M31.from(v)))
  );

  it("interpolates each column independently", () => {
    const evals = polys.map(p => p.evaluate(coset.circleDomain()));
    const result = interpolateColumnsDefault(evals, twiddles);
    expect(result).toHaveLength(2);
    for (const [i, poly] of result.entries()) {
      expect(poly).toBeInstanceOf(CirclePoly);
      expect(poly.coeffs).toEqual([...polys[i]!.coeffs, ...Array(4).fill(M31.zero())]);
    }
  });

  it("evaluates both polynomials on the enlarged canonical domain", () => {
    const result = evaluatePolynomialsDefault(polys, 1, twiddles);
    expect(result).toHaveLength(2);
    for (const [i, evaluation] of result.entries()) {
      expect(evaluation).toBeInstanceOf(CircleEvaluation);
      expect(evaluation.values).toHaveLength(8);
      expect(evaluation.values).toEqual(polys[i]!.evaluate(coset.circleDomain()).values);
    }
  });
});
