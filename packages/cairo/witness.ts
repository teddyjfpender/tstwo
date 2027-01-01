import { airColumns } from './witness-columns';
import { pedersenLookup } from './pedersen';
import { writeRows } from './witness-rows';
import { check, type SparseColumns } from '@tstwo/core/protocol';
import { MultiplicityColumn } from './multiplicity';
import { type adaptCairo } from './adapter';
import { rowPrograms, cairoProgram } from './schedule';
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
// Expand each distinct memory value once into the exact columns committed
// by the two memory components. A 72-bit value has eight 9-bit limbs.
function memoryColumns(values: bigint[], n: number) {
  const cols = Array.from({ length: n }, () => new Uint32Array(height(values.length)));
  for (let i = 0; i < values.length; i++) {
    let value = values[i]!;
    for (let j = 0; j < n && value; j++, value >>= 9n)
      cols[j]![i] = Number(value & 511n);
  }
  return cols;
}
const items = <T>(keys: string[], f: (k: string, i: number) => T): Record<string, T> =>
  Object.fromEntries(keys.map((k, i) => [k, f(k, i)]));
export function expandWitness(input: Input) {
  return buildWitness(input);
}

// The public witness API returns mutable columns. Only the prover can use
// the recorded row positions, before those columns escape its ownership.
export function provingWitness(input: Input) {
  const sparse: SparseColumns = new WeakMap();
  return { ...buildWitness(input, sparse), sparse };
}

function buildWitness(input: Input, sparse?: SparseColumns) {
  const { state_transitions: states, memory, inst_cache: instructions, builtins_segments } = input;
  const { initial_state: a, final_state: b } = states;
  const ids = memory.address_to_id, large = memory.f252_values.map(flatten);
  const bigCols = memoryColumns(large, 28), smallCols = memoryColumns(memory.small_values, 8);
  function felt(id: number) {
    const value = id >= big ? large[id - big] : memory.small_values[id];
    check(value !== undefined, 'invalid Cairo memory id');
    return value;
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
  const counters: MultiplicityColumn[] = [];
  function counter(size: number) {
    const column = new MultiplicityColumn(size, !!sparse);
    counters.push(column);
    return column;
  }
  const pointCounts = counter(builtins_segments.pedersen ? 2 ** 23 : 0);
  const deps = new Map<string, unknown[]>();
  const sigma = new Uint32Array(16),
    keys = new Uint32Array(64);
  const xor12 = states.casm_states_by_opcode.blake_compress_opcode.length
    ? arr(16).map(() => counter(1 << 20))
    : [];
  const vmult = new Map<number, number>();
  const tables = new Map<string, { counts: MultiplicityColumn; radices: number[] }>();
  function tableCounts(name: string, widths: number[]) {
    const counts = counter(2 ** widths.reduce((a, b) => a + b));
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
    const lookups = p.relations
      .filter(({ id }) => !transferred.has(id))
      .map((relation) => ({ ...relation, table: tables.get(relation.id) }));
    // Identical copied rows have identical constraints and range checks
    // unless the AIR reads a row-specific public column.
    const weights = repetitions && !p.fixed && lookups.every(c => c.table)
      ? repetitions : undefined;
    const block = weights ? undefined : airColumns(p, cols, pp);
    const stride = block?.width ?? 1;
    for (let offset = 0; offset < cols[0]!.length; offset += stride) {
      const copies = weights?.[offset] ?? 1;
      if (!copies) continue;
      const regs = block ? block.read(offset)
        : p.base(k => k < p.fixed ? pp[k]!.value(offset) : cols[k - p.fixed]![offset]!);
      for (const j of p.constraints)
        for (let i = 0; i < stride; i++)
          if (regs[j * stride + i] !== 0)
            throw Error('invalid ' + name + ' constraint ' + j + ' row ' + (offset + i));
      for (const { id, values, multiplicity, table } of lookups) {
        const enabled = multiplicity * stride, key = values[0]! * stride;
        for (let i = 0; i < stride; i++) {
          if (regs[enabled + i] !== 1) continue;
          const first = regs[key + i]!;
          if (table) {
            // Pack only the key limbs. XOR's third argument is the output.
            let index = first;
            for (let j = 0; j < table.radices.length; j++)
              index = index * table.radices[j]! + regs[values[j + 1]! * stride + i]!;
            table.counts.add(index, copies);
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
            pointCounts.add(first);
            continue;
          }
          if (id === 'PoseidonRoundKeys') {
            keys[first]!++;
            continue;
          }
          if (id === 'VerifyBitwiseXor_12') {
            const b = regs[values[1]! * stride + i]!;
            xor12[(first >>> 10) * 4 + (b >>> 10)]!.add((first & 1023) * 1024 + (b & 1023));
            continue;
          }
          throw Error('unsupported subsidiary relation ' + id);
        }
      }
    }
  }
  const source = {
    ids, felt, points, deps,
    limb(id: number, k: number) {
      const word = id >= big ? bigCols[k]![id - big] : k < 8 ? smallCols[k]![id] : 0;
      check(word !== undefined, 'invalid Cairo memory limb');
      return word;
    },
    multiplicity(i: number) {
      return vmult.get(instructions[i]![0]) ?? 0;
    },
  };
  function rows(name: string, path: string[], n: number, inputs: unknown[], start = 0) {
    const def = rowPrograms.get(name);
    check(def, 'unsupported witness ' + name);
    const size = height(n);
    const { cols, counts } = writeRows(def, inputs, n, size, start, source);
    add(name, path, cols, start, true, counts);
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
          add(k, path, [pointCounts.values], 0, false);
          return {};
        }
        if (k === 'blake_sigma') {
          add('blake_round_sigma', path, [sigma], 0, false);
          return {};
        }
        if (k === 'verify_bitwise_xor_12') {
          add(k, path, xor12.map(c => c.values), 0, false);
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
  const addresses: Uint32Array[] = [];
  for (let start = 0; start < addrMult.length; start += len) {
    const col = new Uint32Array(len);
    for (let i = 0; i < len; i++) col[i] = ids[start + i + 1] ?? 0;
    addresses.push(col, addrMult.subarray(start, start + len));
  }
  add('addresses', ['memory_address_to_id'], addresses, 0, false);
  function table(name: string, mult: Uint32Array, cols: Uint32Array[]) {
    add(name, ['memory_id_to_value', name + '_claimed_sum'], [...cols, mult]);
    return Math.log2(mult.length);
  }
  const memory_id_to_value = {
    big_log_size: table('big', bigMult, bigCols),
    small_log_size: table('small', smallMult, smallCols),
  };
  const range_checks = items(
    ranges.map((r) => 'rc_' + r.join('_')),
    (k, i) => {
      add(k, ['range_checks', k], [tables.get('RangeCheck_' + k.slice(3))!.counts.values], 0, false);
      return { log_ranges: ranges[i]! };
    },
  );
  const xor = items(
    [4, 7, 8, 9].map((n) => 'verify_bitwise_xor_' + n),
    (k) => {
      add(k, [k], [tables.get('VerifyBitwiseXor_' + k.split('_').pop())!.counts.values], 0, false);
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
  if (sparse) for (const column of counters) column.publish(sparse);
  return { claim, components };
}
