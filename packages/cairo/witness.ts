import { pedersenLookup } from './pedersen';
import { blakeG, blakeRound, poseidonFull, poseidonPartial, width27, roundKeys } from './deduce';
import { SIGMA, P, addM31, subM31, mulM31, check, inv } from '@tstwo/core/protocol';
import { inv as reciprocal, mod } from './vm';
import { type adaptCairo } from './adapter';
import { rowPrograms, cairoProgram, type RowProgram } from './schedule';
import { publicColumns, ranges } from './public';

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
// Rows for these relations are already transferred by the witness schedule.
// Only memory, public tables and instruction lookups need multiplicity counts.
const transferred = new Set([
  'Opcodes',
  'BlakeG',
  'BlakeRound',
  'TripleXor32',
  'Poseidon3PartialRoundsChain',
  'PoseidonFullRoundChain',
  'Cube252',
  'RangeCheckFelt252Width27',
  'PartialEcMul',
]);

// Decode the common operations once per component. The long arithmetic
// chains in Cairo's 252-bit multiplication then read fixed-width operands
// instead of inspecting heterogeneous instruction tuples on every row.
const rowCode = { c: 1, get: 2, '+': 3, '-': 4, '*': 5 };
function decodeRows(ops: RowProgram[1], registers: unknown[]) {
  const code = new Uint32Array(3 * ops.length);
  const tags: Record<string, number> = rowCode;
  for (let i = 0; i < ops.length; i++) {
    const [op, a, b] = ops[i]!;
    if (op === 'c' || op === 'big') {
      // Keep literals out of the u32 operand stream. Some are full felts.
      registers[i] = op === 'big' ? BigInt(a!) : a;
      code[3 * i] = rowCode.c;
    } else {
      code[3 * i] = tags[op] ?? 0;
      code[3 * i + 1] = a ?? 0;
      code[3 * i + 2] = b ?? 0;
    }
  }
  return code;
}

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
  const tables = new Map<string, { counts: Uint32Array; radices: number[] }>();
  function tableCounts(name: string, widths: number[]) {
    const counts = new Uint32Array(2 ** widths.reduce((a, b) => a + b));
    tables.set(name, { counts, radices: widths.slice(1).map((bits) => 2 ** bits) });
  }
  for (const r of ranges) tableCounts('RangeCheck_' + r.join('_'), r);
  for (const n of [4, 7, 8, 9]) tableCounts('VerifyBitwiseXor_' + n, [n, n]);
  function idMult(id: number) {
    if (id >= big) bigMult[id - big]!++;
    else smallMult[id]!++;
  }
  for (const addr of input.public_memory_addresses) {
    addrMult[addr - 1]!++;
    idMult(ids[addr]!);
  }
  function add(
    name: string,
    path: string[],
    cols: Uint32Array[],
    start = 0,
    collect = true,
    repetitions?: Uint32Array,
  ) {
    const log = Math.log2(cols[0]!.length),
      p = cairoProgram(name, log, start);
    check(p.offsets.length === cols.length + p.fixed, 'incorrect width ' + name);
    components.push({ name, path, cols, p });
    if (!collect) return;
    const pp = p.fixedIds.map((k) => fixed.get(k)!);
    const counters = p.relations
      .filter(({ id }) => !transferred.has(id))
      .map((relation) => ({ ...relation, table: tables.get(relation.id) }));
    // Identical copied rows have identical constraints and range checks
    // unless the AIR reads a row-specific public column.
    const weights = repetitions && !p.fixed && counters.every(c => c.table)
      ? repetitions : undefined;
    for (let i = 0; i < cols[0]!.length; i++) {
      const copies = weights?.[i] ?? 1;
      if (!copies) continue;
      const regs = p.base((k) => (k < p.fixed ? pp[k]!.value(i) : cols[k - p.fixed]![i]!));
      for (const j of p.constraints)
        if (regs[j] !== 0) throw Error('invalid ' + name + ' constraint ' + j + ' row ' + i);
      for (const { id, values, multiplicity, table } of counters) {
        if (regs[multiplicity] !== 1) continue;
        const first = regs[values[0]!]!;
        if (table) {
          // Pack only the key limbs. XOR's third argument is the output.
          let index = first;
          for (let j = 0; j < table.radices.length; j++)
            index = index * table.radices[j]! + regs[values[j + 1]!]!;
          check(index < table.counts.length, 'lookup out of range');
          table.counts[index]! += copies;
          continue;
        }
        if (id === 'MemoryAddressToId') {
          addrMult[first - 1]!++;
          continue;
        }
        if (id === 'MemoryIdToBig') {
          idMult(first);
          continue;
        }
        if (id === 'VerifyInstruction') {
          vmult.set(first, 1 + (vmult.get(first) ?? 0));
          continue;
        }
        if (id === 'BlakeRoundSigma') {
          sigma[first]!++;
          continue;
        }
        if (id === 'PedersenPointsTable') {
          pointCounts[first]!++;
          continue;
        }
        if (id === 'PoseidonRoundKeys') {
          keys[first]!++;
          continue;
        }
        if (id === 'VerifyBitwiseXor_12') {
          const b = regs[values[1]!]!;
          xor12[(first >>> 10) * 4 + (b >>> 10)]![(first & 1023) * 1024 + (b & 1023)]!++;
          continue;
        }
        throw Error('unsupported subsidiary relation ' + id);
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
    const reg: any[] = new Array(ops.length);
    const code = decodeRows(ops, reg);
    const blake = name === 'blake_g', wide = name.endsWith('_mod_builtin');
    // Both Poseidon leaf programs depend only on a full field element and
    // the enabled bit. Remember source rows, never witness data across calls.
    const leaf = name === 'cube_252' || name === 'range_check_felt_252_width_27';
    const reuse = leaf && !transfers.length && !ops.some(([op]) => op === 'i' || op === 'mult')
      ? { seen: new Map<bigint, number>(), counts: new Uint32Array(size) }
      : undefined;
    for (let i = 0; i < size; i++) {
      const input = inputs[i < n ? i : deps.has(name) ? i % 16 : 0];
      if (reuse) {
        if (i === n) reuse.seen.clear(); // Padding has a different enabled bit.
        const key = (input as { v: bigint }).v;
        const prior = reuse.seen.get(key);
        if (prior !== undefined) {
          for (const col of cols) col[i] = col[prior]!;
          reuse.counts[prior]!++;
          continue;
        }
        // Bound memory even for a program with entirely distinct inputs.
        if (reuse.seen.size < 4096) reuse.seen.set(key, i);
        reuse.counts[i] = 1;
      }
      for (let j = 0, pc = 0; pc < code.length; j++, pc += 3) {
        const op = code[pc]!;
        if (op === rowCode.c) continue;
        const u = reg[code[pc + 1]!], b = code[pc + 2]!;
        if (op === rowCode.get) {
          reg[j] = u[b];
          continue;
        }
        const v = reg[b];
        if (op) {
          if (typeof u === 'bigint') {
            const t = op === rowCode['+'] ? u + v : op === rowCode['-'] ? u - v : u * v;
            reg[j] = wide ? t : mod(t);
          } else if (op === rowCode['+']) reg[j] = blake ? (u + v) >>> 0 : addM31(u, v);
          else if (op === rowCode['-']) reg[j] = subM31(u, v);
          else reg[j] = mulM31(u, v);
          continue;
        }
        const inst = ops[j]!;
        let x;
        switch (inst[0]) {
          case 'input':
            x = input;
            break;
          case 'mult':
            x = i < n ? (vmult.get(instructions[i]![0]) ?? 0) : 0;
            break;
          case 'tuple':
            x = new Array(inst.length - 1);
            for (let k = 1; k < inst.length; k++) x[k - 1] = reg[Number(inst[k])];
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
            x = ops[inst[1]!]![0].startsWith('PackedBigUInt')
              ? Number((u >> BigInt(12 * v)) & 0xfffn)
              : Number((u >> BigInt(9 * v)) & 0x1ffn);
            break;
          }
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
        if (!Number.isInteger(v) || v < 0 || v >= P) throw Error('invalid witness ' + name + ' col ' + k);
        cols[k]![i] = v;
      }
    }
    add(name, path, cols, start, true, reuse?.counts);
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
      add(k, ['range_checks', k], [tables.get('RangeCheck_' + k.slice(3))!.counts], 0, false);
      return { log_ranges: ranges[i]! };
    },
  );
  const xor = items(
    [4, 7, 8, 9].map((n) => 'verify_bitwise_xor_' + n),
    (k) => {
      add(k, [k], [tables.get('VerifyBitwiseXor_' + k.split('_').pop())!.counts], 0, false);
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
