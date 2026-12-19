import { pedersenLookup } from './pedersen';
import { blakeG, blakeRound, poseidonFull, poseidonPartial, width27, roundKeys } from './deduce';
import { SIGMA } from '../core/src/vcs/blake2s_ref';
import { inv as reciprocal, mod } from './vm';
import { type adaptCairo } from './adapter';
import { rowPrograms, cairoProgram } from './schedule';
import { publicColumns, ranges } from './public';
import { P, addM31, subM31, mulM31 } from '../core/src/fields/m31';
import { check, inv } from '../core/src/stark/math';

export type Input = ReturnType<typeof adaptCairo>;
export type Component = {
  name: string;
  p: ReturnType<typeof cairoProgram>;
  cols: Uint32Array[];
  path: string[];
};
const big = 0x40000000;
const height = (n: number) => 2 ** Math.max(4, Math.ceil(Math.log2(n)));
const arr = (n: number) => Array.from({ length: n }, (_, i) => i);
const opcodeNames = [
  'add',
  'add_small',
  'add_ap',
  'assert_eq',
  'assert_eq_imm',
  'assert_eq_double_deref',
  'blake',
  'call',
  'call_op_1_base_fp',
  'call_rel',
  'generic',
  'jnz',
  'jnz_taken',
  'jump',
  'jump_double_deref',
  'jump_rel',
  'jump_rel_imm',
  'mul',
  'mul_small',
  'qm31',
  'ret',
];
const segmentNames = [
  'output',
  'pedersen',
  'range_check_128',
  'ecdsa',
  'bitwise',
  'ec_op',
  'keccak',
  'poseidon',
  'range_check_96',
  'add_mod',
  'mul_mod',
];
const builtinNames = [
  'add_mod',
  'bitwise',
  'mul_mod',
  'pedersen',
  'poseidon',
  'range_check_96',
  'range_check_128',
];
const width = [7, 5, 7, 3, 6, 1, 1];
function opcode(s: string) {
  if (s === 'qm31') return 'qm_31_add_mul_opcode';
  if (s === 'blake') return 'blake_compress_opcode';
  for (const base of ['add', 'mul', 'call', 'jnz', 'jump', 'assert_eq'])
    if (s.startsWith(base + '_') && s !== 'add_ap') return base + '_opcode' + s.slice(base.length);
  return s + '_opcode';
}
function limbs(v: bigint, n: number, bits: number) {
  const mask = (1n << BigInt(bits)) - 1n;
  return arr(n).map((i) => Number((v >> BigInt(i * bits)) & mask));
}
function flatten(v: number[]) {
  return v.reduceRight((a, x) => (a << 32n) + BigInt(x), 0n);
}
const items = <T>(keys: string[], f: (k: string, i: number) => T): Record<string, T> =>
  Object.fromEntries(keys.map((k, i) => [k, f(k, i)]));
export function expandWitness(input: Input) {
  const { state_transitions: states, memory, inst_cache: instructions, builtins_segments } = input;
  const { initial_state: a, final_state: b } = states;
  const ids = memory.address_to_id;
  function felt(id: number) {
    const v = id >= big ? memory.f252_values[id - big] : memory.small_values[id];
    return typeof v === 'bigint' ? v : flatten(v!);
  }
  const words = (id: number) => limbs(felt(id), 8, 32);
  const ptr = (i: number) => ({ id: ids[i]!, value: Number(felt(ids[i]!)) });
  const section = (s: number, e: number): [number, number[]][] =>
    arr(e - s).map((i) => [ids[s + i]!, words(ids[s + i]!)]);
  const public_segments = items(segmentNames, (_, i) => ({
    start_ptr: ptr(a.ap + i),
    stop_ptr: ptr(b.ap - 11 + i),
  }));
  const output = public_segments.output!;
  const public_memory = {
    program: section(a.pc, a.ap - 2),
    public_segments,
    output: section(output.start_ptr.value, output.stop_ptr.value),
    safe_call: section(a.ap - 2, a.ap),
  };
  const public_data = { public_memory, initial_state: a, final_state: b };
  const components: Component[] = [];
  const fixed = new Map(publicColumns().map((v) => [v.name, v]));
  const addrMult = new Uint32Array(8 * height((ids.length - 1) / 8));
  const bigMult = new Uint32Array(height(memory.f252_values.length)),
    smallMult = new Uint32Array(height(memory.small_values.length));
  const points = pedersenLookup();
  const pointCounts = new Uint32Array(builtins_segments.pedersen ? 2 ** 23 : 0);
  const deps = new Map<string, unknown[]>();
  const sigma = new Uint32Array(16),
    keys = new Uint32Array(64);
  const xor12 = states.casm_states_by_opcode.blake_compress_opcode.length
    ? arr(16).map(() => new Uint32Array(1 << 20))
    : [];
  const vmult = new Map<number, number>();
  const counts = new Map<string, Uint32Array>();
  for (const r of ranges)
    counts.set('RangeCheck_' + r.join('_'), new Uint32Array(2 ** r.reduce((a, b) => a + b)));
  for (const n of [4, 7, 8, 9]) counts.set('VerifyBitwiseXor_' + n, new Uint32Array(2 ** (2 * n)));
  function idMult(id: number) {
    if (id >= big) bigMult[id - big]!++;
    else smallMult[id]!++;
  }
  for (const addr of input.public_memory_addresses) {
    addrMult[addr - 1]!++;
    idMult(ids[addr]!);
  }
  function add(name: string, path: string[], cols: Uint32Array[], start = 0, collect = true) {
    const log = Math.log2(cols[0]!.length),
      p = cairoProgram(name, log, start);
    check(p.offsets.length === cols.length + p.fixed, 'incorrect width ' + name);
    components.push({ name, path, cols, p });
    if (!collect) return;
    const pp = p.fixedIds.map((k) => fixed.get(k)!);
    for (let i = 0; i < 2 ** log; i++) {
      const regs = p.base((k) => (k < p.fixed ? pp[k]!.value(i) : cols[k - p.fixed]![i]!));
      for (const j of p.constraints)
        check(regs[j] === 0, 'invalid ' + name + ' constraint ' + j + ' row ' + i);
      for (const { id, values, multiplicity } of p.relations) {
        if (id === 'Opcodes' || regs[multiplicity] !== 1) continue;
        const v = values.map((k) => regs[k]!);
        if (id === 'MemoryAddressToId') {
          addrMult[v[0]! - 1]!++;
          continue;
        }
        if (id === 'MemoryIdToBig') {
          idMult(v[0]!);
          continue;
        }
        if (id === 'VerifyInstruction') {
          vmult.set(v[0]!, 1 + (vmult.get(v[0]!) ?? 0));
          continue;
        }
        if (id === 'BlakeRoundSigma') {
          sigma[v[0]!]!++;
          continue;
        }
        if (id === 'PedersenPointsTable') {
          pointCounts[v[0]!]!++;
          continue;
        }
        if (id === 'PoseidonRoundKeys') {
          keys[v[0]!]!++;
          continue;
        }
        if (id === 'VerifyBitwiseXor_12') {
          const [a, b] = v as [number, number];
          xor12[(a >>> 10) * 4 + (b >>> 10)]![(a & 1023) * 1024 + (b & 1023)]!++;
          continue;
        }
        if (
          [
            'BlakeG',
            'BlakeRound',
            'TripleXor32',
            'Poseidon3PartialRoundsChain',
            'PoseidonFullRoundChain',
            'Cube252',
            'RangeCheckFelt252Width27',
            'PartialEcMul',
          ].includes(id)
        )
          continue;
        const c = counts.get(id);
        check(c, 'unsupported subsidiary relation ' + id);
        const bits = id.split('_').slice(1).map(Number);
        const index = id.startsWith('RangeCheck')
          ? bits.reduce((acc, n, j) => acc * 2 ** n + v[j]!, 0)
          : v[0]! * 2 ** bits[0]! + v[1]!;
        check(index < c.length, 'lookup out of range');
        c[index]!++;
      }
    }
  }
  function rows(name: string, path: string[], n: number, inputs: unknown[], start = 0) {
    const def = rowPrograms.get(name);
    check(def, 'unsupported witness ' + name);
    const [, ops, outs, targets] = def;
    const size = height(n),
      cols = outs.map(() => new Uint32Array(size));
    // The schedule encodes a heterogeneous tuple register file. Its only
    // source is the pinned static component definition, never the program.
    const transfers = Object.entries(targets).map(([key, indices]) => {
      if (!deps.has(key)) deps.set(key, []);
      const dst = deps.get(key)!,
        offset = dst.length;
      dst.length += size * indices.length;
      return { dst, offset, indices };
    });
    const reg: any[] = [];
    for (let i = 0; i < size; i++) {
      const input = inputs[i < n ? i : deps.has(name) ? i % 16 : 0];
      for (let j = 0; j < ops.length; j++) {
        const inst = ops[j]!,
          u = reg[inst[1]!],
          v = reg[inst[2]!];
        let x;
        switch (inst[0]) {
          case 'input':
            x = input;
            break;
          case 'mult':
            x = i < n ? (vmult.get(instructions[i]![0]) ?? 0) : 0;
            break;
          case 'c':
            x = inst[1];
            break;
          case 'get':
            x = u[inst[2]!];
            break;
          case 'tuple':
            x = inst.slice(1).map((k) => reg[Number(k)]);
            break;
          case 'memory_address_to_id':
            x = ids[u];
            break;
          case 'memory_id_to_big':
            x = felt(u);
            break;
          case 'get_m31': {
            if (typeof u === 'object') {
              x = Number((u.v >> BigInt(27 * v)) & 0x7ffffffn);
              break;
            }
            const bits = ops[inst[1]!]![0].startsWith('PackedBigUInt') ? 12 : 9;
            x = Number((u >> BigInt(bits * v)) & ((1n << BigInt(bits)) - 1n));
            break;
          }
          case 'big':
            x = BigInt(inst[1]!);
            break;
          case 'PackedFelt252::from_limbs':
            x = u.reduceRight((a: bigint, b: number) => a * 512n + BigInt(b), 0n);
            break;
          case 'PackedFelt252::from_m31':
            x = BigInt(u);
            break;
          case 'PackedUInt32::from_limbs':
            x = (u[0] + 65536 * u[1]) >>> 0;
            break;
          case 'PackedBigUInt::<384, 6, 32>::from_packed_felt252_array':
            x = u.reduceRight((a: bigint, b: bigint) => (a << 96n) + BigInt.asUintN(96, b), 0n);
            break;
          case 'widening_mul':
            x = u * v;
            break;
          case 'PackedBigUInt::<768, 12, 64>::from_packed_biguint::<384, 6, 32>':
            x = u;
            break;
          case 'PackedBigUInt::<384, 6, 32>::from_packed_biguint::<768, 12, 64>':
            x = BigInt.asUintN(384, u);
            break;
          case '/':
            x = name === 'partial_ec_mul' ? mod(u * reciprocal(v)) : u / v;
            break;
          case 'PackedPedersenPointsTable::deduce_output':
            x = points.get(u[0]);
            break;
          case 'PackedPartialEcMul::deduce_output':
            x = points.step(u);
            break;
          case 'en':
            x = Number(i < n);
            break;
          case 'start':
            x = start;
            break;
          case 'i':
            x = i;
            break;
          case '+':
            x =
              name === 'blake_g'
                ? (u + v) >>> 0
                : typeof u === 'bigint'
                  ? name.endsWith('_mod_builtin')
                    ? u + v
                    : mod(u + v)
                  : addM31(u, v);
            break;
          case '-':
            x =
              typeof u === 'bigint'
                ? name.endsWith('_mod_builtin')
                  ? u - v
                  : mod(u - v)
                : subM31(u, v);
            break;
          case '*':
            x =
              typeof u === 'bigint'
                ? name.endsWith('_mod_builtin')
                  ? u * v
                  : mod(u * v)
                : mulM31(u, v);
            break;
          case 'neg':
            x = subM31(0, u);
            break;
          case 'inverse':
            x = u ? inv(u) : 0;
            break;
          case 'low':
            x = u & 65535;
            break;
          case 'high':
            x = u >>> 16;
            break;
          case '&':
            x = u & v;
            break;
          case '^':
            x = u ^ v;
            break;
          case '<<':
            x = u << v;
            break;
          case '>>':
            x = u >>> v;
            break;
          case 'eq':
            x = Number(u === v);
            break;
          case 'PackedBlakeRoundSigma::deduce_output':
            x = SIGMA[u];
            break;
          case 'PackedBlakeG::deduce_output':
            x = blakeG(u);
            break;
          case 'blake_round':
            x = blakeRound(u, (a) => Number(felt(ids[a]!)));
            break;
          case 'PackedTripleXor32::deduce_output':
            x = (u[0] ^ u[1] ^ u[2]) >>> 0;
            break;
          case 'PackedFelt252::from_packed_felt252width27':
            x = u.v;
            break;
          case 'PackedFelt252Width27::from_packed_felt252':
            x = { v: u };
            break;
          case 'PackedFelt252Width27::from_limbs':
            x = width27(u);
            break;
          case 'PackedCube252::deduce_output':
            x = { v: mod(u.v ** 3n) };
            break;
          case 'PackedPoseidonRoundKeys::deduce_output':
            x = roundKeys[u[0]];
            break;
          case 'PackedPoseidonFullRoundChain::deduce_output':
            x = poseidonFull(u);
            break;
          case 'PackedPoseidon3PartialRoundsChain::deduce_output':
            x = poseidonPartial(u);
            break;
          default:
            throw Error('unsupported row operation ' + inst[0]);
        }
        reg[j] = x;
      }
      for (const { dst, offset, indices } of transfers)
        for (let k = 0; k < indices.length; k++) dst[offset + k * size + i] = reg[indices[k]!];
      for (let k = 0; k < cols.length; k++) {
        const v = reg[outs[k]!];
        check(Number.isInteger(v) && v >= 0 && v < P, 'invalid witness ' + name + ' col ' + k);
        cols[k]![i] = v;
      }
    }
    add(name, path, cols, start);
    return Math.log2(size);
  }
  const opcodes = items(opcodeNames, (k) => {
    const name = opcode(k),
      input = states.casm_states_by_opcode[name as keyof typeof states.casm_states_by_opcode];
    if (!input.length) return [];
    const log_size = rows(
      name,
      ['opcodes', k, '0'],
      input.length,
      input.map((s) => [s.pc, s.ap, s.fp]),
    );
    return [{ log_size }];
  });
  const inst = instructions.map(([pc, w]) => [
    pc,
    limbs(w, 3, 16),
    [Number((w >> 48n) & 63n) * 8, Number((w >> 54n) & 511n)],
    Number(w >> 63n),
  ]);
  const verify_instruction = {
    log_size: rows('verify_instruction', ['verify_instruction'], inst.length, inst),
  };
  function context(key: string, names: string[]) {
    if (!deps.has(names[0]!)) return { claim: null };
    return {
      claim: items(names, (k) => {
        const path = [key, 'claim', k];
        if (k === 'pedersen_points_table') {
          add(k, path, [pointCounts], 0, false);
          return {};
        }
        if (k === 'blake_sigma') {
          add('blake_round_sigma', path, [sigma], 0, false);
          return {};
        }
        if (k === 'verify_bitwise_xor_12') {
          add(k, path, xor12, 0, false);
          return {};
        }
        if (k === 'poseidon_round_keys') {
          add(k, path, [keys], 0, false);
          return {};
        }
        const input = deps.get(k)!;
        return { log_size: rows(k, path, input.length, input) };
      }),
    };
  }
  const blake_context = context('blake_context', [
    'blake_round',
    'blake_g',
    'blake_sigma',
    'triple_xor_32',
    'verify_bitwise_xor_12',
  ]);
  const builtins = items(
    builtinNames.map((s) => s + '_builtin'),
    (k, i) => {
      const id = builtinNames[i]!,
        key = id.replace('range_check_', 'range_check_bits_');
      const seg = builtins_segments[key];
      if (!seg) return null;
      const start = seg.begin_addr,
        n = (seg.stop_ptr - start) / width[i]!;
      const name = id.startsWith('range_check') ? 'range_check_builtin_bits_' + id.slice(12) : k;
      const log_size = rows(name, ['builtins', k], n, [], start);
      return {
        log_size,
        [k.replace('range_check_128', 'range_check').replace('range_check_96', 'range_check96') +
        '_segment_start']: start,
      };
    },
  );
  const pedersen_context = context('pedersen_context', ['partial_ec_mul', 'pedersen_points_table']);
  const poseidon_context = context('poseidon_context', [
    'poseidon_3_partial_rounds_chain',
    'poseidon_full_round_chain',
    'cube_252',
    'poseidon_round_keys',
    'range_check_felt_252_width_27',
  ]);
  const len = addrMult.length / 8;
  const addresses = arr(16).map((k) =>
    Uint32Array.from(arr(len), (i) => {
      const j = (k >>> 1) * len + i;
      return k % 2 ? addrMult[j]! : (ids[j + 1] ?? 0);
    }),
  );
  add('addresses', ['memory_address_to_id'], addresses, 0, false);
  function table(name: string, mult: Uint32Array, n: number, values: bigint[]) {
    const cols = arr(n).map(() => new Uint32Array(mult.length));
    values.forEach((v, i) => limbs(v, n, 9).forEach((x, j) => (cols[j]![i] = x)));
    add(name, ['memory_id_to_value', name + '_claimed_sum'], [...cols, mult]);
    return Math.log2(mult.length);
  }
  const memory_id_to_value = {
    big_log_size: table('big', bigMult, 28, memory.f252_values.map(flatten)),
    small_log_size: table('small', smallMult, 8, memory.small_values),
  };
  const range_checks = items(
    ranges.map((r) => 'rc_' + r.join('_')),
    (k, i) => {
      add(k, ['range_checks', k], [counts.get('RangeCheck_' + k.slice(3))!], 0, false);
      return { log_ranges: ranges[i]! };
    },
  );
  const xor = items(
    [4, 7, 8, 9].map((n) => 'verify_bitwise_xor_' + n),
    (k) => {
      add(k, [k], [counts.get('VerifyBitwiseXor_' + k.split('_').pop())!], 0, false);
      return {};
    },
  );
  const claim = {
    public_data,
    opcodes,
    verify_instruction,
    blake_context,
    builtins,
    pedersen_context,
    poseidon_context,
    memory_address_to_id: { log_size: Math.log2(len) },
    memory_id_to_value,
    range_checks,
    ...xor,
  };
  return { claim, components };
}
