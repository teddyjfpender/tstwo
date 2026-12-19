import { felt } from './poseidon';
import { FieldElement252 } from '../channel/poseidon';
import type { HashKind } from './merkle';
// serde + bincode 1.3 fixed-int little-endian layout of StarkProof<Blake2sMerkleHasher>.
import { P } from '../fields/m31';
import { type Q, check } from './math';
import type { Hash } from './merkle';

export interface Config {
  hash?: HashKind;
  powBits: number;
  logBlowup: number;
  logLast: number;
  queries: number;
}
export interface Layer {
  witness: Q[];
  hashes: Hash[];
  root: Hash;
}
export interface Proof {
  config: Config;
  roots: Hash[];
  samples: Q[][][];
  paths: Hash[][];
  values: number[][];
  nonce: bigint;
  layers: Layer[];
  last: Q[];
}

export function encode(p: Proof): Uint8Array {
  const bytes: number[] = [];
  const u32 = (n: number) => {
    bytes.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);
  };
  const size = (n: number) => {
    u32(n);
    u32(0);
  };
  const vec = <T>(v: T[], item: (t: T) => void) => {
    size(v.length);
    v.forEach(item);
  };
  const hash = (h: Hash) => {
    if (p.config.hash === 'poseidon252') {
      // starknet-ff 0.3 serializes FieldElement as a decimal string even in bincode.
      const text = felt(h).toBigInt().toString();
      size(text.length);
      for (let i = 0; i < text.length; i++) bytes.push(text.charCodeAt(i));
    } else bytes.push(...h);
  };
  const q = (v: Q) => v.forEach(u32);
  const path = (h: Hash[]) => {
    vec(h, hash);
    size(0);
  };
  const layer = (l: Layer) => {
    vec(l.witness, q);
    path(l.hashes);
    hash(l.root);
  };
  const c = p.config;
  u32(c.powBits);
  u32(c.logBlowup);
  u32(c.logLast);
  size(c.queries);
  vec(p.roots, hash);
  vec(p.samples, (t) => vec(t, (s) => vec(s, q)));
  vec(p.paths, path);
  vec(p.values, (t) => vec(t, u32));
  u32(Number(p.nonce & 0xffffffffn));
  u32(Number(p.nonce >> 32n));
  layer(p.layers[0]!);
  vec(p.layers.slice(1), layer);
  vec(p.last, q);
  u32(c.logLast);
  return Uint8Array.from(bytes);
}

// Validate lengths before allocation. Layout and PCS parameters are supplied
// by the verifier, never selected by the incoming proof.
export function decode(bytes: Uint8Array, c: Config, widths: number[][], layerCount: number): Proof {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const u32 = () => {
    const v = view.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const u64 = () => {
    const v = view.getBigUint64(pos, true);
    pos += 8;
    return v;
  };
  const field = () => {
    const v = u32();
    check(v < P, 'noncanonical M31');
    return v;
  };
  const q = (): Q => [field(), field(), field(), field()];
  const hash = () => {
    if (c.hash === 'poseidon252') {
      const n = Number(u64());
      check(n >= 1 && n <= 76 && pos + n <= bytes.length, 'invalid felt length');
      let value = 0n;
      for (let i = 0; i < n; i++) {
        const digit = bytes[pos++]! - 48;
        check(digit >= 0 && digit <= 9 && !(digit === 0 && i === 0 && n > 1), 'invalid decimal felt');
        value = value * 10n + BigInt(digit);
      }
      const field = FieldElement252.from(value);
      check(field.toBigInt() === value, 'noncanonical felt');
      return field.toBytesBe();
    }
    check(pos + 32 <= bytes.length, 'short hash');
    pos += 32;
    return bytes.subarray(pos - 32, pos);
  };
  function vec<T>(read: (i: number) => T, stride: number, count?: number): T[] {
    const n = Number(u64());
    check(
      (count === undefined || count === n) && n <= (bytes.length - pos) / stride,
      'invalid vector length',
    );
    return Array.from({ length: n }, (_, i) => read(i));
  }
  const path = () => {
    const h = vec(hash, c.hash === 'poseidon252' ? 9 : 32);
    check(u64() === 0n, 'unexpected column witness');
    return h;
  };
  const layer = (): Layer => ({ witness: vec(q, 16), hashes: path(), root: hash() });
  check(
    u32() === c.powBits && u32() === c.logBlowup && u32() === c.logLast && u64() === BigInt(c.queries),
    'PCS mismatch',
  );
  const roots = vec(hash, c.hash === 'poseidon252' ? 9 : 32, widths.length);
  const samples = vec(
    (i) => vec((j) => vec(q, 16, widths[i]![j]!), 8, widths[i]!.length),
    8,
    widths.length,
  );
  const paths = vec(path, 16, widths.length);
  const values = vec(() => vec(field, 4), 8, widths.length);
  const nonce = u64();
  const layers = [layer(), ...vec(layer, 33, layerCount - 1)];
  const last = vec(q, 16, 2 ** c.logLast);
  check(u32() === c.logLast && pos === bytes.length, 'invalid last layer or trailing bytes');
  return { config: c, roots, samples, paths, values, nonce, layers, last };
}
