/** Cairo VM ProverInputInfo to the pinned Stwo Cairo adapter format. */
type Address = { segment_index: number; offset: number };
type Cell = null | { Int: string } | { RelocatableValue: Address };
export interface VmOutput {
  relocatable_trace: { pc: Address; ap: number; fp: number }[];
  relocatable_memory: Cell[][];
  public_memory_offsets: Record<string, number[]>;
  builtins_segments: Record<string, string>;
}
const prime = (1n << 251n) + 17n * (1n << 192n) + 1n;
const smallMax = (1n << 72n) - 1n;
const builtinWidths = new Map([
  ['add_mod', 7],
  ['bitwise', 5],
  ['mul_mod', 7],
  ['pedersen', 3],
  ['poseidon', 6],
  ['range_check96', 1],
  ['range_check', 1],
]);
const opcodes = [
  'generic_opcode',
  'add_ap_opcode',
  'add_opcode',
  'add_opcode_small',
  'assert_eq_opcode',
  'assert_eq_opcode_double_deref',
  'assert_eq_opcode_imm',
  'call_opcode',
  'call_opcode_rel',
  'call_opcode_op_1_base_fp',
  'jnz_opcode',
  'jnz_opcode_taken',
  'jump_opcode_rel_imm',
  'jump_opcode_rel',
  'jump_opcode_double_deref',
  'jump_opcode',
  'mul_opcode_small',
  'mul_opcode',
  'ret_opcode',
  'blake_compress_opcode',
  'qm_31_add_mul_opcode',
] as const;
type Op = (typeof opcodes)[number];
interface State {
  pc: number;
  ap: number;
  fp: number;
}
function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function address(n: number) {
  requireValid(Number.isSafeInteger(n) && n >= 0 && n < 2 ** 27, 'invalid Cairo address');
  return n;
}

// Decode three biased signed offsets and the Cairo VM flag word. Keep the
// instruction as bigint until the low 48 bits have been removed.
function classify(word: bigint, { pc, fp, ap }: State, read: (addr: number) => bigint): Op {
  const offset = (shift: bigint) => Number((word >> shift) & 65535n) - 32768;
  const a = offset(0n),
    b = offset(16n),
    c = offset(32n);
  const flags = Number(word >> 48n);
  requireValid(flags < 1 << 17, 'invalid Cairo extension');
  const ext = flags >>> 15,
    f = flags & 32767;
  const dst = (f & 1 ? fp : ap) + a,
    src = (f & 2 ? fp : ap) + b;
  const mode = (f >>> 2) & 7,
    arithmetic = (f >>> 5) & 3,
    jump = (f >>> 7) & 7,
    update = (f >>> 10) & 3,
    op = f >>> 12;
  const direct = mode === 2 || mode === 4,
    imm = mode === 1;
  const oneSource = direct || (imm && c === 1);
  const plain = update === 0 || update === 2;
  if (ext === 1 || ext === 2) {
    requireValid(direct && !op && !arithmetic && !jump && plain, 'invalid Blake instruction');
    return 'blake_compress_opcode';
  }
  if (ext === 3) {
    requireValid(
      plain && !jump && op === 4 && (arithmetic === 1 || arithmetic === 2) && oneSource,
      'invalid QM31 instruction',
    );
    return 'qm_31_add_mul_opcode';
  }
  if (word === 0x208b7fff7fff7ffen) return 'ret_opcode';
  if (a === -1 && b === -1 && (f & 3) === 3 && !arithmetic && !jump && update === 1 && !op) {
    requireValid(oneSource, 'invalid AP update');
    return 'add_ap_opcode';
  }
  if (a === -1 && f & 1 && !arithmetic && jump < 4 && plain && !op) {
    const fixed = f & 2 && b === -1;
    if (jump === 2 && imm && c === 1 && fixed) return 'jump_opcode_rel_imm';
    if (jump === 2 && direct && fixed) return 'jump_opcode_rel';
    if (jump === 1 && !mode) return 'jump_opcode_double_deref';
    if (jump === 1 && direct && fixed) return 'jump_opcode';
    throw new Error('invalid jump');
  }
  if (a === 0 && b === 1 && !(f & 3) && !arithmetic && jump < 4 && !update && op === 1) {
    if (jump === 2 && imm && c === 1) return 'call_opcode_rel';
    requireValid(jump === 1 && direct, 'invalid call');
    return mode === 2 ? 'call_opcode_op_1_base_fp' : 'call_opcode';
  }
  if (b === -1 && c === 1 && f & 2 && imm && !arithmetic && jump === 4 && plain && !op)
    return read(dst) === 0n ? 'jnz_opcode' : 'jnz_opcode_taken';
  if (!jump && plain && op === 4 && arithmetic < 3) {
    if (!arithmetic && !mode) return 'assert_eq_opcode_double_deref';
    requireValid(oneSource, 'invalid operand');
    if (!arithmetic) {
      requireValid(f & 2 && b === -1, 'invalid assert_eq');
      return imm ? 'assert_eq_opcode_imm' : 'assert_eq_opcode';
    }
    const x = read(src),
      y = read((imm ? pc : mode === 2 ? fp : ap) + c);
    if (arithmetic === 2) return x < 2n ** 36n && y < 2n ** 36n ? 'mul_opcode_small' : 'mul_opcode';
    return x < 2n ** 27n && y < 2n ** 27n && read(dst) < 2n ** 27n ? 'add_opcode_small' : 'add_opcode';
  }
  return 'generic_opcode';
}

export function adaptCairo(vm: VmOutput) {
  const segments = vm.relocatable_memory.slice();
  requireValid(segments.length >= 2 && vm.relocatable_trace.length > 1, 'empty VM output');
  const builtins_segments: Record<string, null | { begin_addr: number; stop_ptr: number }> = {
    add_mod: null,
    bitwise: null,
    output: null,
    mul_mod: null,
    pedersen: null,
    poseidon: null,
    range_check_bits_96: null,
    range_check_bits_128: null,
  };
  for (const [index, builtin] of Object.entries(vm.builtins_segments)) {
    const i = Number(index),
      seg = segments[i],
      w = builtinWidths.get(builtin);
    requireValid(
      w && seg && !(seg.length % w) && seg.every((v) => v !== null),
      'invalid builtin segment',
    );
    if (!seg.length) continue;
    const n = w * Math.max(16, 2 ** Math.ceil(Math.log2(seg.length / w)));
    address(n);
    if (n > seg.length) {
      const padded = seg.slice();
      for (let j = seg.length; j < n; j++) padded.push(seg[seg.length - w + (j % w)]!);
      segments[i] = padded;
    }
  }
  const bases = [1];
  for (const seg of segments) bases.push(address(bases[bases.length - 1]! + seg.length));
  for (const [index, builtin] of Object.entries(vm.builtins_segments)) {
    const i = Number(index),
      start = bases[i]!,
      end = bases[i + 1]!;
    const key =
      builtin === 'range_check'
        ? 'range_check_bits_128'
        : builtin === 'range_check96'
          ? 'range_check_bits_96'
          : builtin;
    if (start !== end) builtins_segments[key] = { begin_addr: start, stop_ptr: end };
  }
  const relocate = ({ segment_index, offset }: Address) => {
    requireValid(
      Number.isInteger(segment_index) && segment_index >= 0 && segment_index < segments.length,
      'invalid segment',
    );
    requireValid(
      Number.isSafeInteger(offset) && offset >= 0 && offset + bases[segment_index]! < 2 ** 32,
      'invalid relocatable value',
    );
    return bases[segment_index]! + offset;
  };
  const words: bigint[] = [0n],
    address_to_id = [0x3fffffff],
    small_values: bigint[] = [],
    f252_values: number[][] = [];
  const ids = new Map<bigint, number>();
  for (const seg of segments)
    for (const cell of seg) {
      const v =
        cell === null ? 0n : 'Int' in cell ? BigInt(cell.Int) : BigInt(relocate(cell.RelocatableValue));
      requireValid(v >= 0n && v < prime, 'noncanonical Cairo felt');
      words.push(v);
      let id = ids.get(v);
      if (id === undefined) {
        if (v <= smallMax) {
          id = small_values.length;
          small_values.push(v);
        } else {
          id = 0x40000000 + f252_values.length;
          f252_values.push(
            Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(32 * i)) & 0xffffffffn)),
          );
        }
        ids.set(v, id);
      }
      address_to_id.push(id);
    }
  const read = (i: number) => {
    requireValid(i > 0 && i < words.length, 'operand outside memory');
    return words[i]!;
  };
  const cache = new Map<number, bigint>();
  const casm_states_by_opcode = Object.fromEntries(opcodes.map((k) => [k, [] as State[]])) as Record<
    Op,
    State[]
  >;
  const stateAt = (i: number): State => {
    const v = vm.relocatable_trace[i]!;
    return {
      pc: relocate(v.pc),
      ap: address(bases[1]! + address(v.ap)),
      fp: address(bases[1]! + address(v.fp)),
    };
  };
  const last = vm.relocatable_trace.length - 1;
  for (let i = 0; i < last; i++) {
    const s = stateAt(i),
      word = read(s.pc);
    cache.set(s.pc, word);
    casm_states_by_opcode[classify(word, s, read)].push(s);
  }
  const public_memory_addresses: number[] = [];
  for (const [index, offsets] of Object.entries(vm.public_memory_offsets)) {
    const segment_index = Number(index);
    for (const offset of offsets) {
      const a = relocate({ segment_index, offset });
      requireValid(a < bases[segment_index + 1]!, 'public address out of bounds');
      public_memory_addresses.push(a);
    }
  }
  return {
    state_transitions: { initial_state: stateAt(0), final_state: stateAt(last), casm_states_by_opcode },
    memory: { config: { small_max: smallMax }, address_to_id, f252_values, small_values },
    inst_cache: [...cache.entries()].sort(([a], [b]) => a - b),
    public_memory_addresses,
    builtins_segments,
    public_segment_context: { present: Array<boolean>(11).fill(true) },
  };
}

// Rust serde_json uses exact u128 literals. Serialize only the generated
// numeric/boolean record above without a lossy JS number round trip.
export function encodeCairoInput(input: ReturnType<typeof adaptCairo>): string {
  return JSON.stringify(input, (_, v) => (typeof v === 'bigint' ? '#' + v : v)).replace(
    /"#([0-9]+)"/g,
    '$1',
  );
}
