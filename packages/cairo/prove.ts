import {
  run,
  Blake2sChannel,
  layoutPlan,
  checkSamples,
  type Col,
  grindPlan,
  mix,
  draw,
  type LayerStore,
  batches,
  interactionMasks,
  type drawRelations,
  box,
  randomPoint,
  one,
  check,
  unbox,
  times,
  type Q,
} from '@tstwo/core/protocol';
import { executeCairo } from './vm';
import { adaptCairo, type VmOutput } from './adapter';
import { expandWitness, provingWitness } from './witness';
import { type Preprocessing, publicColumns, publicValues, ranges, preprocess } from './public';
import { mixCairoClaim, checkNativeCairo, checkDecodedCairo } from './check';
import { readCairoProof, feltJson, starkJson, encodeDecodedCairoProof } from './proof';

const relations = [
  'Opcodes',
  'VerifyInstruction',
  'BlakeRound',
  'BlakeG',
  'BlakeRoundSigma',
  'TripleXor32',
  'Poseidon3PartialRoundsChain',
  'PoseidonFullRoundChain',
  'Cube252',
  'PoseidonRoundKeys',
  'RangeCheckFelt252Width27',
  'PartialEcMul',
  'PedersenPointsTable',
  'MemoryAddressToId',
  'MemoryIdToBig',
  ...ranges.map((r) => 'RangeCheck_' + r.join('_')),
  ...[4, 7, 8, 9, 12].map((n) => 'VerifyBitwiseXor_' + n),
];
type Witness = ReturnType<typeof expandWitness>;
function elements(ch: Blake2sChannel, w: Witness): ReturnType<typeof drawRelations> {
  const arity = new Map<string, number>();
  for (const { p } of w.components)
    for (const { id, values } of p.relations) {
      check(relations.includes(id), 'unknown Cairo relation ' + id);
      arity.set(id, Math.max(arity.get(id) ?? 0, values.length));
    }
  return new Map(
    relations.map((id) => {
      const [z, alpha] = ch.draw_felts(2).map(unbox),
        powers = [one];
      while (powers.length < (arity.get(id) ?? 0))
        powers.push(times(powers[powers.length - 1]!, alpha!));
      return [id, { z: z!, powers, padded: true }];
    }),
  );
}
function claims(w: Witness, sums: Q[]) {
  const { public_data: _, ...rest } = w.claim;
  const out = structuredClone({ ...rest, memory_id_to_value: {} });
  for (const [i, { path }] of w.components.entries()) {
    let o = out as Record<string, unknown>;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string, unknown>;
    const last = path[path.length - 1]!,
      v = feltJson(sums[i]!);
    o[last] = last.endsWith('_claimed_sum') ? v : { claimed_sum: v };
  }
  return out;
}
function layout(w: Witness, root: Uint8Array, powBits: number, queries: number, pedersen: boolean) {
  const c = { powBits, queries, logBlowup: 1, logLast: 0 };
  check(
    Number.isInteger(powBits) &&
      powBits >= 0 &&
      powBits <= 32 &&
      Number.isInteger(queries) &&
      queries > 0 &&
      queries <= 2 ** 25,
    'invalid Cairo parameters',
  );
  const ch = Blake2sChannel.create();
  for (const v of [powBits, c.logBlowup, queries, c.logLast]) ch.mix_u64(v);
  mix(ch, root);
  mixCairoClaim(ch, w.claim);
  const info = publicColumns(pedersen),
    trees: Col[][] = [[], [], [], []];
  function append(tree: number, log: number, mask: number[]) {
    const col = { tree, idx: trees[tree]!.length, log, mask };
    trees[tree]!.push(col);
    return col;
  }
  const fixed = new Map(info.map(({ name, log }) => [name, append(0, log, [])]));
  const programs = w.components.map((v) => v.p);
  const components = programs.map((p) => {
    const input = p.offsets.map((mask, i) => {
      if (i >= p.fixed) return append(1, p.log, mask);
      const name = p.fixedIds[i]!,
        col = fixed.get(name);
      check(col && col.log === p.log, 'wrong public column ' + name + ' for ' + p.log);
      col.mask = mask;
      return col;
    });
    const lookup = interactionMasks(p).map((mask) => append(2, p.log, mask));
    return { p, input, lookup };
  });
  const total = programs.reduce((a, p) => a + p.constraints.length + batches(p), 0),
    comp = Math.max(...programs.map((p) => p.comp));
  for (let k = 0; k < 4; k++) append(3, comp, [0]);
  const groups = new Map<number, Col[]>();
  for (const col of trees.flat()) {
    const l = col.log + 1;
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l)!.push(col);
  }
  const sizes = [...groups.keys()].sort((a, b) => b - a);
  return {
    c,
    ch,
    root,
    trees,
    components,
    programs,
    total,
    comp,
    groups,
    sizes,
    max: sizes[0]!,
    last: 3,
    hasLookup: true,
  };
}

export const publicRoot = (pedersen: boolean) =>
  pedersen
    ? 'ef02228a59997c478853657909348a95fd09ec87abf834708503721ed40af070'
    : 'bb1af3e6a51ad4390f6a24f8637c2e2a6f1d5dd8e6933cd1b2e22230125e93c2';

export function checkPublicRoot({ tree, pedersen }: Preprocessing) {
  const root = Array.from(tree.root, b => b.toString(16).padStart(2, '0')).join('');
  check(root === publicRoot(pedersen), 'unexpected Cairo preprocessed root');
}

export interface ProvingOptions {
  storeLayer?: LayerStore;
  preprocessed?: Preprocessing;
  powBits?: number;
  queries?: number;
  progress?: (stage: string) => void;
}
/** Generate an all_cairo_stwo proof without a Rust runtime. The default
 * parameters match the low-security interoperability suite. */
export function proveCairoStandalone(program: Uint8Array, opts: ProvingOptions = {}) {
  try {
    return run(cairoPlan(program, opts), opts.preprocessed?.openPages);
  } finally {
    opts.preprocessed?.pages?.clear();
  }
}
export function* cairoPlan(program: Uint8Array | VmOutput, opts: ProvingOptions = {}) {
  const w = provingWitness(adaptCairo(program instanceof Uint8Array ? executeCairo(program) : program));
  opts.progress?.('witness');
  const needsPoints = w.claim.pedersen_context.claim !== null;
  const cached = opts.preprocessed ?? preprocess({ pedersen: needsPoints });
  check(!needsPoints || cached.pedersen, 'Pedersen execution needs canonical preprocessing');
  checkPublicRoot(cached);
  opts.progress?.('preprocessing');
  const l = layout(w, cached.tree.root, opts.powBits ?? 8, opts.queries ?? 18, cached.pedersen);
  const { ch } = l;
  const pp = publicColumns(cached.pedersen, cached.points).map((col, i) => {
    if (!l.trees[0]![i]!.mask.length) return new Uint32Array();
    check(cached.polys[i]!.length, 'large active sequence requires full preprocessing');
    if (cached.rawColumns) return cached.rawColumns[i]!;
    if (col.name.startsWith('pedersen_points_')) return cached.points[Number(col.name.slice(16))]!;
    return publicValues(col);
  });
  let interaction_pow = 0;
  const { proof, claimedSums } = yield* layoutPlan(
    l,
    w.components.flatMap((v) => v.cols),
    pp,
    {
      cached,
      sparse: w.sparse,
      progress: opts.progress,
      store: opts.storeLayer,
      *draw() {
        interaction_pow = Number(yield* grindPlan(ch, 24));
        ch.mix_u64(interaction_pow);
        check(ch.trailing_zeros() >= 24, 'interaction grind failed');
        opts.progress?.('grind');
        return elements(ch, w);
      },
      bind(_, sums) {
        for (const v of sums) ch.mix_felts([box(v)]);
        opts.progress?.('logup');
      },
    },
  );
  opts.progress?.('fri');
  const json = new TextEncoder().encode(
    JSON.stringify({
      claim: w.claim,
      interaction_pow,
      interaction_claim: claims(w, claimedSums),
      stark_proof: starkJson(proof),
    }),
  );
  const sizes = l.trees.slice(0, 3).map((t) => t.map((col) => col.log));
  const decoded = checkNativeCairo(json, sizes);
  return { json, sizes, ...encodeDecodedCairoProof(decoded) };
}

// Re-execute the supplied program to bind its exact statement and derive
// component layout. This check intentionally costs more than succinct
// verification with external trusted public data.
export function checkCairoExecution(
  program: Uint8Array,
  json: Uint8Array,
  params: { powBits: number; queries: number; pedersen: boolean },
) {
  const w = expandWitness(adaptCairo(executeCairo(program)));
  const decoded = readCairoProof(json);
  const { raw, proof: p } = decoded;
  check(JSON.stringify(raw.claim) === JSON.stringify(w.claim), 'unexpected Cairo execution');
  const root = Uint8Array.from(publicRoot(params.pedersen).match(/../g)!, b => parseInt(b, 16));
  check(
    p.roots[0]?.length === root.length && root.every((v, i) => p.roots[0]![i] === v) &&
      p.roots.length === 4 &&
      p.config.logBlowup === 1 &&
      p.config.logLast === 0 &&
      p.config.powBits === params.powBits &&
      p.config.queries === params.queries,
    'incorrect Cairo parameters',
  );
  const l = layout(w, root, params.powBits, params.queries, params.pedersen);
  const { ch } = l;
  const sums: Q[] = w.components.map(({ path }) => {
    let value = raw.interaction_claim;
    for (const k of path) value = (value as Record<string, unknown>)[k];
    if (!path[path.length - 1]!.endsWith('_claimed_sum'))
      value = (value as { claimed_sum: unknown }).claimed_sum;
    return (value as number[][]).flat() as Q;
  });
  check(
    JSON.stringify(claims(w, sums)) === JSON.stringify(raw.interaction_claim),
    'unexpected interaction structure',
  );
  check(
    Number.isSafeInteger(raw.interaction_pow) && raw.interaction_pow >= 0,
    'invalid interaction nonce',
  );
  const sizes = l.trees.slice(0, 3).map((t) => t.map((col) => col.log));
  checkDecodedCairo(decoded, sizes);
  for (const t of l.trees)
    for (const col of t)
      check(p.samples[col.tree]![col.idx]!.length === col.mask.length, 'incorrect Cairo sample mask');
  mix(ch, p.roots[1]!);
  ch.mix_u64(raw.interaction_pow);
  const el = elements(ch, w);
  for (const q of sums) ch.mix_felts([box(q)]);
  mix(ch, p.roots[2]!);
  const alpha = draw(ch);
  mix(ch, p.roots[3]!);
  checkSamples(l, el, sums, p.samples, randomPoint(draw(ch)), alpha);
  return w.claim.public_data;
}
