import { prime, check } from '@tstwo/core/protocol';
export { prime };
export function mod(a: bigint) {
  const r = a < 0n || a >= prime ? a % prime : a;
  return r < 0n ? r + prime : r;
}
export function inv(v: bigint) {
  check(v !== 0n, 'division by zero');
  let a = prime,
    b = v,
    x = 0n,
    y = 1n;
  while (b) {
    const q = a / b;
    [a, b] = [b, a % b];
    [x, y] = [y, x - q * y];
  }
  return mod(x);
}
