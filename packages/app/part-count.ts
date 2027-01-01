// Bound each Cairo execution by the VM's trace, stack and builtin capacities.
// Hash byte limits align with compression blocks. The last part adds padding.
export const hashPartSize = { sha2: 1024, 'sha2-chain': 16, sha3: 1088, 'sha3-chain': 8 } as const;
export const programPartSize = { fib: 131072, blake: 32768, 'blake-chain': 512 } as const;
const limits = new Map(Object.entries({
  ...hashPartSize, ...programPartSize, ec: 256,
}));

/** Number of separately verified Cairo proofs needed for one measured input. */
export function partCount(axis: string, n: number): number {
  if (axis === 'mat-mul') return n === 128 ? 64 : n === 64 ? 8 : 1;
  return Math.ceil(n / (limits.get(axis) ?? n));
}
