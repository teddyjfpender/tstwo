// This order assigns shared-worker operation numbers. The generator,
// worker and host must agree on every supported BLAKE2s message width.
export const hashWidths = [1, 4, 8, 10, 16, 17, 20, 32, 73, 21, 24, 48, 18, 26] as const;
export const hashOps = hashWidths.map(width => `hash${width}` as const);
export type HashOp = (typeof hashOps)[number];

export function hashOp(width: number) {
  const widths: readonly number[] = hashWidths;
  return hashOps[widths.indexOf(width)];
}
