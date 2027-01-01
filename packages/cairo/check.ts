// Shared transcript, lookup and PCS checks. The caller also checks the
// statement and AIR via checkCairoExecution or the native verifier.
import {
  P,
  addM31,
  mulM31,
  Blake2sChannel,
  verifyOpenings,
  draw,
  mix,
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
} from '@tstwo/core/protocol';
import { readCairoProof, type DecodedCairoProof, type PublicData, type Segment } from './proof';

const state = (s: PublicData['initial_state']) => [s.pc, s.ap, s.fp];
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
  // Accumulate the sum of reciprocal denominators with one final
  // inversion. No list of public memory denominators needs to survive.
  let product: Q = [1, 0, 0, 0], sum: Q = zero;
  function addTerm(v: Q) {
    sum = plus(times(sum, v), product);
    product = times(product, v);
  }
  // MemoryIdToBig combines [id, limb_0, ..., limb_27] with powers of
  // the same challenge for every address. Ignore zero limbs, which are
  // common in program words, and scale the remaining powers by M31.
  const [z, alpha] = elements[14]!;
  const powers = [alpha!];
  for (let i = 1; i < 28; i++) powers.push(times(powers[i - 1]!, alpha!));
  function memory(addr: number, id: number, limbs: number[]) {
    const value: Q = [id, 0, 0, 0];
    for (let i = 0; i < 28; i++) {
      const k = (9 * i) >>> 5,
        shift = (9 * i) & 31;
      let word = (limbs[k] ?? 0) >>> shift;
      if (shift > 23) word |= (limbs[k + 1] ?? 0) << (32 - shift);
      word &= 511;
      if (!word) continue;
      const scale = powers[i]!;
      for (let j = 0; j < 4; j++) value[j] = addM31(value[j]!, mulM31(word, scale[j]!));
    }
    addTerm(combine(13, [addr, id]));
    addTerm(minus(value, z!));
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
  addTerm(combine(0, state(b)));
  addTerm(minus(zero, combine(0, state(a))));
  check(!equal(product, zero), 'degenerate public lookup');
  return times(sum, inverse(product));
}

export function checkNativeCairo(proof: Uint8Array, sizes: number[][]) {
  const decoded = readCairoProof(proof);
  checkDecodedCairo(decoded, sizes);
  return decoded;
}

export function checkDecodedCairo({ raw, proof: p }: DecodedCairoProof, sizes: number[][]) {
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
