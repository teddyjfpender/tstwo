// Shared transcript, lookup and PCS checks. The caller also checks the
// statement and AIR via checkCairoExecution or the native verifier.
import { P } from '../core/src/fields/m31';
import { Blake2sChannel } from '../core/src/channel/blake2';
import { verifyOpenings } from '../core/src/stark';
import { draw, mix } from '../core/src/stark/fri';
import {
  type Q,
  check,
  minus,
  plus,
  times,
  inverse,
  zero,
  equal,
  box,
  unbox,
  randomPoint,
} from '../core/src/stark/math';
import { parseStark } from './proof';

type State = { pc: number; ap: number; fp: number };
type Memory = [number, number[]][];
type Pointer = { id: number; value: number };
type Segment = { start_ptr: Pointer; stop_ptr: Pointer };
interface PublicData {
  initial_state: State;
  final_state: State;
  public_memory: {
    public_segments: Record<string, Segment | null>;
    program: Memory;
    output: Memory;
    safe_call: Memory;
  };
}
const state = (s: State) => [s.pc, s.ap, s.fp];
const segments = (d: PublicData) =>
  Object.values(d.public_memory.public_segments).filter((v): v is Segment => v !== null);

function mixPublic(ch: Blake2sChannel, d: PublicData) {
  const m = d.public_memory;
  for (const s of segments(d))
    for (const ptr of [s.start_ptr, s.stop_ptr]) {
      ch.mix_u64(ptr.id);
      ch.mix_u64(ptr.value);
    }
  ch.mix_u32s(m.output.flatMap(([, limbs]) => limbs));
  ch.mix_u64(m.safe_call.length);
  for (const [id, limbs] of m.safe_call) {
    ch.mix_u64(id);
    for (const v of limbs) ch.mix_u64(v);
  }
  for (const v of [...state(d.initial_state), ...state(d.final_state)]) ch.mix_u64(v);
}

// Each relation draws z and alpha in one BLAKE2s block. Only the opcode,
// memory-address and memory-value relations occur in public data.
function publicLookup(ch: Blake2sChannel, d: PublicData) {
  const elements = Array.from({ length: 15 }, () => ch.draw_felts(2).map(unbox));
  const combine = (j: number, words: number[]) => {
    const [z, alpha] = elements[j]!;
    let t: Q = zero;
    for (let i = words.length - 1; i >= 0; i--) t = plus(times(t, alpha!), [words[i]!, 0, 0, 0]);
    return minus(t, z!);
  };
  const denominators: Q[] = [];
  function memory(addr: number, id: number, limbs: number[]) {
    const words = [id];
    for (let i = 0; i < 252; i += 9) {
      const k = i >>> 5,
        shift = i & 31;
      let word = (limbs[k] ?? 0) >>> shift;
      if (shift > 23) word |= (limbs[k + 1] ?? 0) << (32 - shift);
      words.push(word & 511);
    }
    denominators.push(combine(13, [addr, id]), combine(14, words));
  }
  const { initial_state: a, final_state: b, public_memory: m } = d;
  for (const [base, section] of [
    [a.pc, m.program],
    [a.ap - 2, m.safe_call],
    [b.ap, m.output],
  ] as const)
    section.forEach(([id, limbs], i) => memory(base + i, id, limbs));
  const seg = segments(d);
  seg.forEach(({ start_ptr: x, stop_ptr: y }, i) => {
    memory(a.ap + i, x.id, [x.value]);
    memory(b.ap - seg.length + i, y.id, [y.value]);
  });
  denominators.push(combine(0, state(b)), minus(zero, combine(0, state(a))));
  // One inversion for all public memory entries.
  let product: Q = [1, 0, 0, 0],
    sum: Q = zero;
  for (const v of denominators) {
    sum = plus(times(sum, v), product);
    product = times(product, v);
  }
  check(!equal(product, zero), 'degenerate public lookup');
  return times(sum, inverse(product));
}

export function checkNativeCairo(proof: Uint8Array, sizes: number[][]) {
  const raw = JSON.parse(new TextDecoder().decode(proof));
  const p = parseStark(raw.stark_proof);
  const ch = Blake2sChannel.create(),
    c = p.config;
  for (const v of [c.powBits, c.logBlowup, c.queries, c.logLast]) ch.mix_u64(v);
  mix(ch, p.roots[0]!);
  const data: PublicData = raw.claim.public_data;
  mixCairoClaim(ch, raw.claim);
  mix(ch, p.roots[1]!);
  ch.mix_u64(raw.interaction_pow);
  check(ch.trailing_zeros() >= 24, 'incorrect Cairo interaction PoW');
  let sum = publicLookup(ch, data);
  function interaction(value: unknown, key: string) {
    if (value === null) return;
    if (key.endsWith('claimed_sum')) {
      check(
        Array.isArray(value) &&
          value.length === 2 &&
          value.every(
            (pair) =>
              Array.isArray(pair) &&
              pair.length === 2 &&
              pair.every((x) => Number.isInteger(x) && x >= 0 && x < P),
          ),
        'noncanonical interaction claim',
      );
      const v = (value as number[][]).flat() as Q;
      sum = plus(sum, v);
      ch.mix_felts([box(v)]);
      return;
    }
    for (const [k, v] of Object.entries(value as object)) interaction(v, k);
  }
  interaction(raw.interaction_claim, 'interaction_claim');
  check(equal(sum, zero), 'incorrect Cairo LogUp sum');
  mix(ch, p.roots[2]!);
  draw(ch); // Composition randomizer, used separately for the AIR evaluation.
  mix(ch, p.roots[3]!);
  const point = randomPoint(draw(ch));
  const comp = Math.max(...sizes[1]!) + 1;
  const logs = [...sizes, Array<number>(4).fill(comp)];
  check(logs.length === 4 && p.samples.length === 4, 'invalid Cairo trees');
  const trees = logs.map((t, tree) => {
    check(t.length === p.samples[tree]!.length, 'wrong Cairo trace width');
    return t.map((log, idx) => {
      const n = p.samples[tree]![idx]!.length;
      check(n === 1 || (tree === 0 && n === 0) || (tree === 2 && n === 2), 'unexpected Cairo mask');
      return { tree, idx, log, mask: n === 2 ? [2 ** log - 1, 0] : n === 1 ? [0] : [] };
    });
  });
  const groups = new Map<number, (typeof trees)[number]>();
  for (const t of trees)
    for (const col of t) {
      const l = col.log + c.logBlowup;
      if (!groups.has(l)) groups.set(l, []);
      groups.get(l)!.push(col);
    }
  const heights = [...groups.keys()].sort((a, b) => b - a),
    max = heights[0]!;
  check(p.layers.length === max - c.logBlowup - c.logLast, 'wrong Cairo FRI depth');
  verifyOpenings({ trees, groups, sizes: heights, max, c, ch }, p, point);
}

export function mixCairoClaim(ch: Blake2sChannel, statement: { public_data: PublicData }) {
  mixPublic(ch, statement.public_data);
  function claim(value: unknown, key: string) {
    if (value === null || key === 'public_data' || key === 'range_checks') return;
    if (typeof value === 'number') {
      ch.mix_u64(value);
      return;
    }
    if (Array.isArray(value)) ch.mix_u64(value.length);
    for (const [k, v] of Object.entries(value as object)) claim(v, k);
  }
  claim(statement, 'claim');
}
