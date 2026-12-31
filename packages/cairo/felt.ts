import { prime } from '../core/src/channel/hades';
import { check } from '../core/src/stark/math';
export { prime };
export const mod = (a: bigint) => (a < 0n || a >= prime ? ((a % prime) + prime) % prime : a);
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
