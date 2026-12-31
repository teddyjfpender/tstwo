// Starknet width-three permutation. Constants are SHA256("Hades" + decimal index) mod p.
import { constants } from './hades-constants';
export const prime = (1n << 251n) + 17n * (1n << 192n) + 1n;
const cube = (x: bigint) => ((x * x % prime) * x) % prime;
const reduce = (x: bigint) => (x % prime + prime) % prime;

export function poseidonSmall([a, b, c]: [bigint, bigint, bigint]): [bigint, bigint, bigint] {
  for (let i = 0; i < 273; i += 3) {
    a += constants[i]!;
    b += constants[i + 1]!;
    c = cube((c + constants[i + 2]!) % prime);
    // During partial rounds the first two lanes are only added or
    // multiplied by small constants, so defer their modular reductions.
    if (i < 12 || i >= 261) {
      a = cube(a % prime);
      b = cube(b % prime);
    }
    const sum = a + b + c;
    a = sum + 2n * a;
    b = sum - 2n * b;
    c = sum - 3n * c;
  }
  return [reduce(a), reduce(b), reduce(c)];
}
export const poseidonHash = (x: bigint, y: bigint) => poseidonSmall([x, y, 2n])[0];
export function poseidonHashMany(values: readonly bigint[]) {
  let x = 0n, y = 0n, z = 0n;
  for (let i = 0; i <= values.length; i += 2) {
    x += values[i] ?? 1n;
    y += values[i + 1] ?? (i === values.length ? 0n : 1n);
    [x, y, z] = poseidonSmall([x, y, z]);
  }
  return x;
}
