import { SIGMA, P, addM31, subM31, mulM31, check, inv } from '@tstwo/core/protocol';
import { blakeG, blakeRound, poseidonFull, poseidonPartial, width27, roundKeys } from './deduce';
import { inv as reciprocal, mod } from './felt';
import type { pedersenLookup } from './pedersen';
import type { RowProgram } from './schedule';
import { wordColumns } from './witness-columns';

interface RowSource {
  ids: number[];
  felt(id: number): bigint;
  limb(id: number, k: number): number;
  multiplicity(i: number): number;
  points: ReturnType<typeof pedersenLookup>;
  deps: Map<string, unknown[]>;
}

// Decode the common operations once per component. The long arithmetic
// chains in Cairo's 252-bit multiplication then read fixed-width operands
// instead of inspecting heterogeneous instruction tuples on every row.
const rowCode = { c: 1, get: 2, '+': 3, '-': 4, '*': 5, memoryLimb: 6 };
function decodeRows(ops: RowProgram[1], registers: unknown[]) {
  const code = new Uint32Array(3 * ops.length);
  const tags: Record<string, number> = rowCode;
  for (let i = 0; i < ops.length; i++) {
    const [op, a, b] = ops[i]!;
    if (op === 'c' || op === 'big') {
      // Keep literals out of the u32 operand stream. Some are full felts.
      registers[i] = op === 'big' ? BigInt(a!) : a;
      code[3 * i] = rowCode.c;
    } else if (op === 'get_m31' && ops[a!]![0] === 'memory_id_to_big' && ops[b!]![0] === 'c') {
      // A direct limb lookup can address the memory table by id. Keep
      // computed felts and wider packed integers on their original path.
      code[3 * i] = rowCode.memoryLimb;
      code[3 * i + 1] = ops[a!]![1]!;
      code[3 * i + 2] = ops[b!]![1]!;
    } else {
      code[3 * i] = tags[op] ?? 0;
      code[3 * i + 1] = a ?? 0;
      code[3 * i + 2] = b ?? 0;
    }
  }
  return code;
}

// Consecutive Poseidon chains can have identical round inputs and different
// chain ids. Only reuse them if the schedule forwards the id to column zero
// verbatim and never consumes it in a formula or a subsidiary component.
function forwardsChainId([name, ops, outs, targets]: RowProgram) {
  if (name !== 'poseidon_3_partial_rounds_chain' && name !== 'poseidon_full_round_chain') return false;
  if (ops[0]?.[0] !== 'input' || ops[1]?.[0] !== 'get' || ops[1][1] !== 0 || ops[1][2] !== 0)
    return false;
  if (outs[0] !== 1 || outs.slice(1).some(r => r < 2) ||
      Object.values(targets).some(rs => rs.some(r => r < 2))) return false;
  for (let i = 2; i < ops.length; i++) {
    const [op, ...args] = ops[i]!;
    if (op === 'c' || op === 'big') continue;
    if (op === 'get') {
      if (args[0] === 1 || (args[0] === 0 && args[1] === 0)) return false;
    } else if (op === 'input' || args.some(r => r < 2)) return false;
  }
  return true;
}

type Chain = [number, number, { v: bigint }[]];
function sameRound(x: Chain, y: Chain) {
  return x[1] === y[1] && x[2].length === y[2].length &&
    x[2].every((word, i) => word.v === y[2][i]!.v);
}

function sameWords(x: number[], y: number[]) {
  return x.length === y.length && x.every((word, i) => word === y[i]);
}

// Zero marks a fresh row. A positive entry is the one-based source row
// to copy. Never reuse across the enabled/disabled boundary.
function repeatedRows(def: RowProgram, inputs: unknown[], n: number, size: number, padding: number) {
  const [name, ops, , targets] = def;
  if (ops.some(([op]) => op === 'i' || op === 'mult')) return;
  const leaf = name === 'cube_252' || name === 'range_check_felt_252_width_27';
  if (leaf && !Object.keys(targets).length) {
    // A Poseidon leaf depends only on a full field element and the
    // enabled bit. Count repeated rows for the subsidiary range tables.
    const from = new Uint32Array(size), counts = new Uint32Array(size);
    const seen = new Map<bigint, number>();
    for (let i = 0; i < size; i++) {
      if (i === n) seen.clear();
      const key = (inputs[i < n ? i : i % padding] as { v: bigint }).v;
      const prior = seen.get(key);
      if (prior === undefined) {
        if (seen.size < 4096) seen.set(key, i);
        counts[i] = 1;
      } else {
        from[i] = prior + 1;
        counts[prior]!++;
      }
    }
    return { from, counts, chain: false };
  }
  const chain = forwardsChainId(def), blake = name === 'blake_g';
  if (!chain && !blake && size <= n + padding) return;
  const from = new Uint32Array(size);
  if (chain || blake) {
    for (let i = 1; i < n; i++) {
      const equal = chain
        ? sameRound(inputs[i] as Chain, inputs[i - 1] as Chain)
        : sameWords(inputs[i] as number[], inputs[i - 1] as number[]);
      if (equal) from[i] = i;
    }
  }
  for (let i = n + padding; i < size; i++) from[i] = i - padding + 1;
  return { from, chain, counts: undefined };
}

function fillRepeated<T>(column: { [index: number]: T }, from: Uint32Array, offset: number, start: number) {
  for (let i = start; i < from.length; i++) {
    const src = from[i]!;
    if (src) column[offset + i] = column[offset + src - 1]!;
  }
}

// The component owns its output columns. Dependency rows are reserved in
// transfer order so both the scalar writer and repeated rows use the same
// locations, including disabled padding.
export function writeRows(
  def: RowProgram,
  inputs: unknown[],
  n: number,
  size: number,
  start: number,
  source: RowSource,
) {
  const packed = wordColumns(def, inputs, n, size, start, source);
  if (packed) return { cols: packed, counts: undefined };
  const { ids, felt, points, deps } = source;
  const [name, ops, outs, targets] = def;
  const cols = outs.map(() => new Uint32Array(size));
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
  const padding = deps.has(name) ? 16 : 1;
  const repeats = repeatedRows(def, inputs, n, size, padding);
  for (let i = 0; i < size; i++) {
    const input = inputs[i < n ? i : i % padding];
    if (repeats?.from[i]) {
      if (repeats.chain && i < n) {
        const id = (input as Chain)[0];
        check(Number.isInteger(id) && id >= 0 && id < P, 'invalid chain id');
        cols[0]![i] = id;
      }
      continue;
    }
    for (let j = 0, pc = 0; pc < code.length; j++, pc += 3) {
      const op = code[pc]!;
      if (op === rowCode.c) continue;
      const u = reg[code[pc + 1]!], b = code[pc + 2]!;
      if (op === rowCode.memoryLimb) {
        reg[j] = source.limb(u, b);
        continue;
      }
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
          x = i < n ? source.multiplicity(i) : 0;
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
  // Complete one column at a time for locality. Transfer destinations
  // follow the same repetition map as the trace columns.
  if (repeats) {
    const { from, chain } = repeats;
    for (let k = 0; k < cols.length; k++)
      fillRepeated(cols[k]!, from, 0, chain && k === 0 ? n : 0);
    for (const { dst, offset, indices } of transfers)
      for (let k = 0; k < indices.length; k++)
        fillRepeated(dst, from, offset + k * size, 0);
  }
  return { cols, counts: repeats?.counts };
}
