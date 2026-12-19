import { SIGMA } from '../core/src/vcs/blake2s_ref';
import keys from './protocol/keys.json';
import { mod } from './vm';

const rotate = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;
export function blakeG([a, b, c, d, m, n]: [number, number, number, number, number, number]) {
  a = (a + b + m) >>> 0;
  d = rotate(d ^ a, 16);
  c = (c + d) >>> 0;
  b = rotate(b ^ c, 12);
  a = (a + b + n) >>> 0;
  d = rotate(d ^ a, 8);
  c = (c + d) >>> 0;
  b = rotate(b ^ c, 7);
  return [a, b, c, d];
}
export function blakeRound(
  [chain, round, [state, addr]]: [number, number, [number[], number]],
  read: (a: number) => number,
) {
  const s = state.slice(),
    m = SIGMA[round]!.map((i) => read(addr + i));
  for (let i = 0; i < 8; i++) {
    const a = i % 4,
      b = 4 + ((a + (i >> 2)) % 4),
      c = 8 + ((a + 2 * (i >> 2)) % 4),
      d = 12 + ((a + 3 * (i >> 2)) % 4);
    const result = blakeG([s[a]!, s[b]!, s[c]!, s[d]!, m[i * 2]!, m[i * 2 + 1]!]);
    for (const [j, k] of [a, b, c, d].entries()) s[k] = result[j]!;
  }
  return [chain, round + 1, [s, addr]];
}
export function width27(limbs: number[]) {
  return { v: limbs.reduceRight((a, x) => (a << 27n) + BigInt(x), 0n) };
}
export const roundKeys = keys.map((k) => [0, 10, 20].map((i) => width27(k.slice(i, i + 10))));
type Wide = { v: bigint };
const cube = (x: bigint) => mod(x * x * x);
export function poseidonFull([chain, round, state]: [number, number, [Wide, Wide, Wide]]) {
  const x = cube(state[0].v),
    y = cube(state[1].v),
    z = cube(state[2].v);
  return [
    chain,
    round + 1,
    [3n * x + y + z, x - y + z, x + y - 2n * z].map((v, i) => ({ v: mod(v + roundKeys[round]![i]!.v) })),
  ];
}
export function poseidonPartial([chain, round, [a, b, c, d]]: [
  number,
  number,
  [Wide, Wide, Wide, Wide],
]) {
  for (const k of roundKeys[round]!) {
    const z = cube(d.v),
      v = mod(8n * a.v + 4n * b.v + 6n * c.v + 2n * (d.v - z + k.v));
    [a, b, c, d] = [c, d, { v: z }, { v }];
  }
  return [chain, round + 1, [a, b, c, d]];
}
