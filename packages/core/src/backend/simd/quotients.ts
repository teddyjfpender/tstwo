import type { CircleDomain } from "../../poly/circle/domain";
import { PackedM31 } from "./m31";
import { PackedQM31 } from "./qm31";
import type { CM31Column } from "./column";
import type { QM31 } from "../../fields/qm31";
import { accumulateQuotients as cpuQuotients } from "../cpu/quotients";

export interface QuotientConstants {
  lineCoeffs: Array<Array<[QM31, QM31, QM31]>>;
  batchRandomCoeffs: QM31[];
  denominatorInverses: CM31Column[];
}

/** Use the CPU implementation until native vector lanes are available. */
export function accumulateQuotients(...args: Parameters<typeof cpuQuotients>) {
  if (!args[1].length) throw new Error("expected at least one quotient column");
  return cpuQuotients(...args);
}

export function accumulateRowQuotients(
  sampleBatches: { columnsAndValues: [number, unknown][] }[],
  columns: (PackedM31 | {data: PackedM31[]})[],
  quotientConstants: QuotientConstants,
  quadRow: number,
  spacedYs: PackedM31
): PackedQM31[] {
  const rowAccumulator: PackedQM31[] = [
    PackedQM31.zero(),
    PackedQM31.zero(),
    PackedQM31.zero(),
    PackedQM31.zero()
  ];

  for (let batchIdx = 0; batchIdx < sampleBatches.length; batchIdx++) {
    const sampleBatch = sampleBatches[batchIdx]!;
    const lineCoeffs = quotientConstants.lineCoeffs[batchIdx]!;
    const batchCoeff = quotientConstants.batchRandomCoeffs[batchIdx]!;
    const denominatorInverses = quotientConstants.denominatorInverses[batchIdx]!;

    const numerator: PackedQM31[] = [
      PackedQM31.zero(),
      PackedQM31.zero(),
      PackedQM31.zero(),
      PackedQM31.zero()
    ];

    for (let colIdx = 0; colIdx < sampleBatch.columnsAndValues.length; colIdx++) {
      const [columnIndex] = sampleBatch.columnsAndValues[colIdx]!;
      const [a, b, c] = lineCoeffs[colIdx]!;
      
      const column = columns[columnIndex]!;
      const cvalues: PackedQM31[] = [];
      
      for (let i = 0; i < 4; i++) {
        const packed = column instanceof PackedM31 ? column : column.data[quadRow * 4 + i]!;
        cvalues.push(PackedQM31.broadcast(c).mul(PackedQM31.fromPackedM31(packed)));
      }

      // The numerator is the line equation: c * value - a * point.y - b
      // 4 consecutive points in the domain in bit reversed order are:
      //   P, -P, P + H, -P + H
      // H being the half point (-1,0). The y values for these are:
      //   P.y, -P.y, -P.y, P.y
      const spacedAy = PackedQM31.broadcast(a).mul(PackedQM31.fromPackedM31(spacedYs));
      const [t0, t1] = spacedAy.interleave(spacedAy.neg());
      const [t2, t3] = t0.interleave(t0.neg());
      const [t4, t5] = t1.interleave(t1.neg());
      const ay = [t2, t3, t4, t5];

      for (let i = 0; i < 4; i++) {
        numerator[i] = numerator[i]!.add(
          cvalues[i]!.sub(ay[i]!).sub(PackedQM31.broadcast(b))
        );
      }
    }

    for (let i = 0; i < 4; i++) {
      const inv = denominatorInverses.data[quadRow * 4 + i]!.toArray();
      const terms = numerator[i]!.toArray().map((v, lane) => v.mulCM31(inv[lane]!));
      rowAccumulator[i] = rowAccumulator[i]!
        .mul(PackedQM31.broadcast(batchCoeff))
        .add(PackedQM31.fromArray(terms));
    }
  }

  return rowAccumulator;
}
