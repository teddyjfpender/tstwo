import { Poseidon252Channel } from '../channel/poseidon';
import { P, mulM31, addM31 } from '../fields/m31';
import { Blake2sChannel } from '../channel/blake2';
import { type Air, type Program, compile } from './air';
import { type Config, encode, decode } from './codec';
import { draw, mix, proveFri, verifyFri } from './fri';
import {
  type Q,
  type Point,
  Domain,
  at,
  basis,
  box,
  check,
  doubleBaseX,
  doubleX,
  equal,
  inv,
  inverse,
  one,
  plus,
  randomPoint,
  sample,
  shiftedIndex,
  shiftedPoint,
  times,
  zero,
} from './math';
import { type Hash, Tree, emptyRoot, verifyTree } from './merkle';
import { quotients } from './quotients';

export type { Air, Row, Expr } from './air';
export type { Config } from './codec';

/** Parameters belong to the verifier. Use mixLogSize for the Stwo Book transcript. */
export interface Options extends Config {
  mixLogSize?: boolean;
  /** Pin the statement to a specific trace commitment when required. */
  traceRoot?: Uint8Array;
  /** Required and verifier-owned when the AIR reads public columns. */
  preprocessedRoot?: Uint8Array;
}
const compositionMasks = [[0], [0], [0], [0]];
const same = (a: Hash, b: Hash) => a.length === b.length && a.every((v, i) => v === b[i]);

function setup(air: Air, c: Options) {
  const program = compile(air);
  const { log, comp } = program;
  check(
    [c.logLast, c.logBlowup, c.queries, c.powBits].every(Number.isSafeInteger) &&
      c.logLast >= 0 &&
      c.logLast <= 10 &&
      c.logLast <= log - 2 &&
      c.logBlowup >= 1 &&
      c.logBlowup <= 16 &&
      comp + c.logBlowup <= 30 &&
      c.queries > 0 &&
      c.queries <= 0xffffffff &&
      c.powBits >= 0 &&
      c.powBits <= 32,
    'invalid PCS config',
  );
  check(c.hash === undefined || c.hash === 'blake2s' || c.hash === 'poseidon252', 'unsupported channel');
  const ch = c.hash === 'poseidon252' ? Poseidon252Channel.create() : Blake2sChannel.create();
  check(
    program.fixed ? c.preprocessedRoot?.length === 32 : !c.preprocessedRoot,
    'incorrect preprocessed root configuration',
  );
  const root = c.preprocessedRoot ?? emptyRoot(c.hash);
  mix(ch, root);
  if (c.mixLogSize) ch.mix_u64(log);
  return { program, ch, root, logs: [comp + c.logBlowup, log + c.logBlowup] as const };
}

function composition(program: Program, trace: Uint32Array[], domain: Domain, alpha: Q) {
  const { log, comp, offsets, constraints } = program;
  const cols = Array.from({ length: 4 }, () => new Uint32Array(2 ** comp));
  const weights: Q[] = [one];
  while (weights.length < constraints.length) weights.push(times(weights[weights.length - 1]!, alpha));
  weights.reverse();
  // Vanishing is constant on each coset of the trace subgroup.
  const denoms = new Map<number, number>();
  for (let i = 0; i < domain.x.length; i++) {
    let x = domain.x[i]!;
    for (let j = 1; j < log; j++) x = doubleBaseX(x);
    if (!denoms.has(x)) denoms.set(x, inv(x));
    const reciprocal = denoms.get(x)!;
    const regs = program.base((col, j) => trace[col]![shiftedIndex(i, comp, log, offsets[col]![j]!)]!);
    for (let k = 0; k < 4; k++) {
      let sum = 0;
      for (let j = 0; j < constraints.length; j++)
        sum = addM31(sum, mulM31(weights[j]![k]!, regs[constraints[j]!]!));
      cols[k]![i] = mulM31(sum, reciprocal);
    }
  }
  return cols.map((col) => domain.transform(col, true));
}

function checkSamples(program: Program, samples: Q[][][], point: Point, alpha: Q) {
  let denominator = point.x;
  for (let i = 1; i < program.log; i++) denominator = doubleX(denominator);
  let value = zero;
  for (const v of program.secure(samples[0]!.concat(samples[1]!))) value = plus(times(value, alpha), v);
  let actual = zero;
  for (let k = 0; k < 4; k++) {
    const e: Q = [0, 0, 0, 0];
    e[k] = 1;
    actual = plus(actual, times(samples[2]![k]![0]!, e));
  }
  check(equal(times(value, inverse(denominator)), actual), 'AIR constraints not satisfied');
}

function pointsFor(program: Program, p: Point) {
  const points = new Map([[0, p]]);
  for (const mask of program.offsets)
    for (const m of mask) if (!points.has(m)) points.set(m, shiftedPoint(p, program.log, m));
  return points;
}

const rowReader = (cols: Uint32Array[]) => {
  const row = new Uint32Array(cols.length);
  return (i: number) => {
    for (let j = 0; j < cols.length; j++) row[j] = cols[j]![i]!;
    return row;
  };
};

/** Prove a single AIR over canonical, bit-reversed circle evaluations. */
export function prove(
  air: Air,
  trace: readonly Uint32Array[],
  c: Options,
  preprocessed: readonly Uint32Array[] = [],
): Uint8Array {
  const {
    program,
    ch,
    root,
    logs: [max, min],
  } = setup(air, c);
  const { log, comp, offsets, fixed } = program;
  const inputs = [...preprocessed, ...trace];
  check(preprocessed.length === fixed && inputs.length === offsets.length, 'trace width mismatch');
  for (const col of inputs) {
    check(col instanceof Uint32Array && col.length === 2 ** log, 'trace length mismatch');
    for (const v of col) check(v < P, 'noncanonical trace');
  }
  const domains = new Map<number, Domain>();
  function domain(l: number) {
    if (!domains.has(l)) domains.set(l, new Domain(l));
    return domains.get(l)!;
  }
  const polys = inputs.map((col) => domain(log).transform(col, true));
  const extended = polys.map((col) => domain(min).transform(col, false));
  const allRows = rowReader(extended);
  const fixedRows = rowReader(extended.slice(0, fixed));
  const rows = fixed ? rowReader(extended.slice(fixed)) : allRows;
  const prep = fixed ? new Tree(min, new Map([[min, fixedRows]]), c.hash) : undefined;
  if (prep) check(same(prep.root, root), 'incorrect public columns');
  const tree = new Tree(min, new Map([[min, rows]]), c.hash);
  if (c.traceRoot) check(same(tree.root, c.traceRoot), 'unexpected trace commitment');
  mix(ch, tree.root);
  const alpha = draw(ch);
  const evals = min === comp ? extended : polys.map((col) => domain(comp).transform(col, false));
  const coords = composition(program, evals, domain(comp), alpha);
  const compRows = rowReader(coords.map((col) => domain(max).transform(col, false)));
  const compTree = new Tree(max, new Map([[max, compRows]]), c.hash);
  mix(ch, compTree.root);
  const point = randomPoint(draw(ch)),
    points = pointsFor(program, point);
  const bases = new Map<number, Q[]>();
  for (const [m, p] of points) bases.set(m, basis(p, m === 0 ? comp : log));
  const traceSamples = polys.map((col, i) => offsets[i]!.map((m) => sample(col, bases.get(m)!)));
  const samples = [
    traceSamples.slice(0, fixed),
    traceSamples.slice(fixed),
    coords.map((col) => [sample(col, bases.get(0)!)]),
  ];
  checkSamples(program, samples, point, alpha);
  ch.mix_felts(samples.flat(2).map(box));
  const random = draw(ch);
  const columns = new Map([
    [
      max,
      quotients(samples[2]!, compositionMasks, points, random, domain(max).x, domain(max).y, compRows),
    ],
    [min, quotients(traceSamples, offsets, points, random, domain(min).x, domain(min).y, allRows)],
  ]);
  const { layers, last, nonce, qs } = proveFri(ch, c, columns, domain);
  const small = [...new Set(qs.map((i) => i >>> (max - min)))];
  return encode({
    config: c,
    roots: [root, tree.root, compTree.root],
    samples,
    paths: [
      prep?.open(new Map([[min, small]])) ?? [],
      tree.open(new Map([[min, small]])),
      compTree.open(new Map([[max, qs]])),
    ],
    values: [
      prep ? small.flatMap((i) => Array.from(fixedRows(i))) : [],
      small.flatMap((i) => Array.from(rows(i))),
      qs.flatMap((i) => Array.from(compRows(i))),
    ],
    layers,
    last,
    nonce,
  });
}

/** Verify serialized bytes without the witness. Throws on malformed or invalid proofs. */
export function verifyOrThrow(air: Air, bytes: Uint8Array, c: Options): void {
  const {
    program,
    ch,
    root,
    logs: [max, min],
  } = setup(air, c);
  const widths = program.offsets.map((a) => a.length);
  const p = decode(
    bytes,
    c,
    [widths.slice(0, program.fixed), widths.slice(program.fixed), [1, 1, 1, 1]],
    program.comp - c.logLast,
  );
  check(same(p.roots[0]!, root), 'preprocessed root mismatch');
  if (!program.fixed) check(!p.paths[0]!.length && !p.values[0]!.length, 'bad empty tree');
  if (c.traceRoot) check(same(p.roots[1]!, c.traceRoot), 'unexpected trace commitment');
  mix(ch, p.roots[1]!);
  const alpha = draw(ch);
  mix(ch, p.roots[2]!);
  const point = randomPoint(draw(ch)),
    points = pointsFor(program, point);
  checkSamples(program, p.samples, point, alpha);
  ch.mix_felts(p.samples.flat(2).map(box));
  const random = draw(ch);
  verifyFri(ch, p, max, (qs) => {
    const answers = new Map<number, Map<number, Q>>();
    for (const l of [max, min]) {
      const idx = l === max ? 2 : 1,
        masks = idx === 2 ? compositionMasks : program.offsets;
      const positions = [...new Set(qs.map((i) => i >>> (max - l)))];
      const xs = new Uint32Array(positions.length),
        ys = new Uint32Array(positions.length);
      const rows = positions.map((i, k) => {
        [xs[k], ys[k]] = at(l, i);
        return [] as number[];
      });
      const samples: Q[][] = [];
      for (const t of idx === 1 && program.fixed ? [0, 1] : [idx]) {
        const width = p.samples[t]!.length,
          values = p.values[t]!;
        check(values.length === positions.length * width, 'wrong queried value count');
        samples.push(...p.samples[t]!);
        const group = new Map<number, number[]>();
        positions.forEach((i, k) => {
          const row = values.slice(k * width, (k + 1) * width);
          group.set(i, row);
          rows[k]!.push(...row);
        });
        verifyTree(
          p.roots[t]!,
          l,
          new Map([[l, (i) => group.get(i)!]]),
          new Map([[l, positions]]),
          p.paths[t]!,
          c.hash,
        );
      }
      const v = quotients(samples, masks, points, random, xs, ys, (k) => rows[k]!);
      answers.set(l, new Map(positions.map((i, k) => [i, v[k]!])));
    }
    return answers;
  });
}

export function verify(air: Air, bytes: Uint8Array, c: Options): boolean {
  try {
    verifyOrThrow(air, bytes, c);
    return true;
  } catch {
    return false;
  }
}

/** Interpolate and commit a rectangular trace in bit-reversed circle order. */
export function traceCommitment(
  trace: readonly Uint32Array[],
  logBlowup: number,
  hash?: Config['hash'],
): Uint8Array {
  const log = Math.log2(trace[0]?.length ?? 0);
  check(
    Number.isInteger(log) &&
      log >= 2 &&
      Number.isInteger(logBlowup) &&
      logBlowup >= 1 &&
      logBlowup <= 16 &&
      log + logBlowup <= 30,
    'invalid trace domain',
  );
  const source = new Domain(log),
    target = new Domain(log + logBlowup);
  const extended = trace.map((col) => {
    check(
      col instanceof Uint32Array && col.length === 2 ** log && col.every((v) => v < P),
      'invalid column',
    );
    return target.transform(source.transform(col, true), false);
  });
  return new Tree(target.log, new Map([[target.log, rowReader(extended)]]), hash).root;
}
