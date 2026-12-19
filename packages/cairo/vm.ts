import { pedersen, poseidonSmall } from '@scure/starknet';
import { compress } from '../core/src/vcs/blake2s_ref';
import { type Q, plus, times, minus, inverse, check } from '../core/src/stark/math';
import type { VmOutput } from './adapter';

export const prime = 2n ** 251n + 17n * 2n ** 192n + 1n;
export const mod = (a: bigint) => (a < 0n || a >= prime ? ((a % prime) + prime) % prime : a);
type Address = { segment_index: number; offset: number };
type Value = Address | bigint;
const ptr = (segment_index: number, offset: number): Address => {
  check(
    Number.isSafeInteger(offset) && offset >= 0 && offset < 2 ** 32,
    'invalid VM address ' + offset,
  );
  return { segment_index, offset };
};
const int = (x: Value | undefined) => {
  check(typeof x === 'bigint', 'expected Cairo integer');
  return x;
};
const address = (x: Value | undefined) => {
  check(typeof x === 'object', 'expected Cairo pointer');
  return x;
};
const step = (a: Address, n: number) => ptr(a.segment_index, a.offset + n);
const signed = (v: bigint) => Number(v > prime / 2n ? v - prime : v);
function eq(a: Value, b: Value) {
  return (
    a === b ||
    (typeof a === 'object' &&
      typeof b === 'object' &&
      a.segment_index === b.segment_index &&
      a.offset === b.offset)
  );
}
function add(a: Value, b: Value, sub = false): Value {
  if (typeof a === 'bigint' && typeof b === 'bigint') return mod(sub ? a - b : a + b);
  if (typeof a === 'object' && typeof b === 'object') {
    check(sub && a.segment_index === b.segment_index, 'invalid pointer arithmetic');
    return mod(BigInt(a.offset - b.offset));
  }
  if (typeof b === 'bigint') return step(address(a), signed(b) * (sub ? -1 : 1));
  check(!sub, 'cannot subtract pointer from integer');
  return step(b, signed(int(a)));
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
function qm(v: Value): Q {
  let n = int(v);
  const q: Q = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const x = Number(n & 0xfffffffffn);
    check(x < 2147483647, 'invalid QM31 limb');
    q[i] = x;
    n >>= 36n;
  }
  check(n === 0n, 'invalid QM31 encoding');
  return q;
}
function compute(a: Value, b: Value, mul: boolean, reverse: boolean, ext: number) {
  if (ext === 3) {
    const x = qm(a),
      y = qm(b);
    const q = mul ? times(x, reverse ? inverse(y) : y) : reverse ? minus(x, y) : plus(x, y);
    return q.reduceRight((n, v) => (n << 36n) + BigInt(v), 0n);
  }
  if (!mul) return add(a, b, reverse);
  return mod(int(a) * (reverse ? inv(int(b)) : int(b)));
}
const builtinNames = [
  'output',
  'pedersen',
  'range_check',
  'ecdsa',
  'bitwise',
  'ec_op',
  'keccak',
  'poseidon',
  'range_check96',
  'add_mod',
  'mul_mod',
];
const slots = [2, 3, 4, 0, 5, 0, 0, 6, 7, 8, 9];
const range = (n: number, base = 0) => Array.from({ length: n }, (_, i) => base + i);

/** Execute compiled Cairo zero in the all_cairo_stwo proof layout. No hint text is evaluated. */
export function executeCairo(compiled: Uint8Array, limit = 10_000_000): VmOutput {
  const program = JSON.parse(new TextDecoder().decode(compiled));
  check(
    BigInt(program.prime) === prime &&
      program.identifiers?.['__main__.__start__']?.pc === 0 &&
      program.identifiers?.['__main__.__end__']?.pc === 4,
    'unsupported Cairo proof layout',
  );
  check(
    JSON.stringify(program.builtins) === JSON.stringify(builtinNames),
    'unsupported builtin layout',
  );
  const code = program.data.map((x: string) => {
    const v = BigInt(x);
    check(v >= 0n && v < prime, 'noncanonical program word');
    return v;
  }) as bigint[];
  const mem: (Value | undefined)[][] = [
    code,
    [ptr(1, 2), 0n, ...slots.map((i) => (i ? ptr(i, 0) : 0n))],
    ...range(8).map(() => []),
    [0n, 0n, 0n, 0n],
  ];
  const alloc = () => ptr(mem.push([]) - 1, 0);
  function put(p: Address, v: Value) {
    check(p.offset < 2 ** 27, 'memory address out of bounds');
    const s = mem[p.segment_index]!,
      prev = s[p.offset];
    check(
      prev === undefined || eq(prev, v),
      'inconsistent Cairo memory at ' + p.segment_index + ':' + p.offset,
    );
    s[p.offset] = v;
  }
  function load(p: Address): Value | undefined {
    const { segment_index: s, offset: i } = p,
      m = mem[s]!;
    if (m[i] !== undefined) return m[i];
    if (s === 5 && i % 5 >= 2) {
      const j = i - (i % 5),
        x = int(m[j]),
        y = int(m[j + 1]);
      check(x < 1n << 251n && y < 1n << 251n, 'invalid bitwise operands');
      return (m[i] = [x & y, x ^ y, x | y][(i % 5) - 2]!);
    }
    if (s === 3 && i % 3 === 2) return (m[i] = BigInt(pedersen(int(m[i - 2]), int(m[i - 1]))));
    if (s === 6 && i % 6 >= 3) {
      const j = i - (i % 6);
      const values = poseidonSmall([int(m[j]), int(m[j + 1]), int(m[j + 2])]);
      values.forEach((v, k) => put(ptr(s, j + 3 + k), v));
    }
    return m[i];
  }
  const trace: VmOutput['relocatable_trace'] = [];
  let pc = 0,
    ap = 2,
    fp = 2;
  check(Number.isSafeInteger(limit) && limit > 0, 'invalid step limit');
  for (;;) {
    check(trace.length < limit, 'Cairo step limit exceeded');
    trace.push({ pc: ptr(0, pc), ap, fp });
    if (pc === 4) break;
    for (const hint of program.hints?.[pc] ?? []) {
      check(hint.code.trim() === 'memory[ap] = segments.add()', 'unsupported hint at pc ' + pc);
      put(ptr(1, ap), alloc());
    }
    const w = code[pc];
    check(w !== undefined && w < 1n << 65n, 'invalid instruction at pc ' + pc);
    const off = (shift: bigint) => Number((w >> shift) & 65535n) - 32768;
    const f = Number(w >> 48n),
      ext = f >>> 15,
      op = (f >>> 12) & 7,
      upd = (f >>> 10) & 3,
      jump = (f >>> 7) & 7,
      arith = (f >>> 5) & 3,
      mode = (f >>> 2) & 7;
    check(
      [0, 1, 2, 4].includes(mode) &&
        [0, 1, 2, 4].includes(op) &&
        [0, 1, 2, 4].includes(jump) &&
        upd !== 3 &&
        arith !== 3 &&
        (jump !== 4 || arith === 0) &&
        (mode !== 1 || off(32n) === 1),
      'invalid Cairo flags',
    );
    // Mirror the pinned cairo-vm decoder before touching operand memory.
    if (ext === 1 || ext === 2)
      check(
        op === 0 && (mode === 2 || mode === 4) && !arith && !jump && upd !== 1,
        'invalid BLAKE2s flags',
      );
    if (ext === 3)
      check(op === 4 && mode !== 0 && arith !== 0 && !jump && upd !== 1, 'invalid QM31 flags');
    if (op === 1)
      check(off(0n) === 0 && off(16n) === 1 && !upd && (f & 3) === 0, 'invalid Cairo call');
    if (op === 2)
      check(
        off(0n) === -2 && off(32n) === -1 && (f & 1) === 1 && mode === 2 && !arith && jump === 1,
        'invalid Cairo return',
      );
    const da = ptr(1, (f & 1 ? fp : ap) + off(0n)),
      xa = ptr(1, (f & 2 ? fp : ap) + off(16n)),
      next = pc + (mode === 1 ? 2 : 1);
    if (op === 1) {
      put(da, ptr(1, fp));
      put(xa, ptr(0, next));
    }
    let dst = load(da),
      x = load(xa);
    const ya = step(
      mode === 0 ? address(x) : mode === 1 ? ptr(0, pc) : ptr(1, mode === 2 ? fp : ap),
      off(32n),
    );
    let y = load(ya);
    if (op === 4 && dst !== undefined) {
      if (y === undefined) {
        check(!arith || x !== undefined, 'underdetermined Cairo assertion');
        y = arith ? compute(dst, x!, arith === 2, true, ext) : dst;
        put(ya, y);
      } else if (x === undefined && arith) {
        x = compute(dst, y, arith === 2, true, ext);
        put(xa, x);
      }
    }
    check(x !== undefined && y !== undefined, 'missing Cairo operands at pc ' + pc);
    const res = arith ? compute(x, y, arith === 2, false, ext) : y;
    if (op === 4) {
      put(da, res);
      dst = res;
    }
    check(dst !== undefined, 'missing Cairo destination at pc ' + pc);
    if (ext === 1 || ext === 2) {
      const read = (p: Value, n: number) =>
        range(n).map((i) => {
          const z = int(load(step(address(p), i)));
          check(z < 1n << 32n, 'bad BLAKE2s word');
          return Number(z);
        });
      const out = address(load(ptr(1, ap)));
      check(int(dst) < 1n << 32n, 'bad BLAKE2s count');
      compress(read(x, 8), read(y, 16), Number(dst), 0, ext === 2 ? 0xffffffff : 0, 0).forEach(
        (v, i) => put(step(out, i), BigInt(v >>> 0)),
      );
    }
    if (op === 1) fp = ap + 2;
    if (op === 2) {
      check(address(dst).segment_index === 1, 'invalid return frame');
      fp = address(dst).offset;
    }
    if (jump === 1) {
      check(address(res).segment_index === 0, 'jump outside program');
      pc = address(res).offset;
    } else if (jump === 2) pc += signed(int(res));
    else if (jump === 4 && dst !== 0n) pc += signed(int(y));
    else pc = next;
    ap = ptr(1, ap + (op === 1 ? 2 : upd === 1 ? signed(int(res)) : upd === 2 ? 1 : 0)).offset;
  }
  check(fp === 2 && ap >= 13, 'bad Cairo final state');
  for (const [i, s] of slots.entries()) {
    const v = mem[1]![ap - 11 + i];
    check(
      v !== undefined && eq(v, s ? ptr(s, mem[s]!.length) : 0n),
      'invalid builtin stop pointer ' + i,
    );
  }
  for (const s of [4, 7])
    for (const x of mem[s]!) check(int(x) < 1n << BigInt(s === 4 ? 128 : 96), 'range check failed');
  // Validate supplied outputs as well as cells deduced on first read.
  for (const [segment, stride, inputs] of [
    [3, 3, 2],
    [5, 5, 2],
    [6, 6, 3],
  ] as const) {
    const cells = mem[segment]!;
    check(cells.length % stride === 0, 'partial builtin instance');
    for (let i = 0; i < cells.length; i += stride) {
      const values = cells.slice(i, i + inputs).map(int);
      let outputs: bigint[];
      if (segment === 3) outputs = [BigInt(pedersen(values[0]!, values[1]!))];
      else if (segment === 5) {
        const [a, b] = values as [bigint, bigint];
        check(a < 1n << 251n && b < 1n << 251n, 'invalid bitwise operands');
        outputs = [a & b, a ^ b, a | b];
      } else outputs = poseidonSmall(values as [bigint, bigint, bigint]);
      for (const [j, z] of outputs.entries()) {
        const k = i + inputs + j;
        if (segment === 5 || cells[k] !== undefined) put(ptr(segment, k), z);
      }
    }
  }
  const offsets = Object.fromEntries(mem.slice(0, 11).map((_, i) => [i, [] as number[]]));
  offsets[0] = range(code.length);
  offsets[1] = [...range(13), ...range(11, ap - 11)];
  offsets[2] = range(mem[2]!.length);
  return {
    relocatable_trace: trace,
    relocatable_memory: mem.map((s) =>
      Array.from(s, (v) =>
        v === undefined
          ? null
          : typeof v === 'bigint'
            ? { Int: '0x' + v.toString(16) }
            : { RelocatableValue: v },
      ),
    ),
    public_memory_offsets: offsets,
    builtins_segments: {
      3: 'pedersen',
      4: 'range_check',
      5: 'bitwise',
      6: 'poseidon',
      7: 'range_check96',
      8: 'add_mod',
      9: 'mul_mod',
    },
  };
}
