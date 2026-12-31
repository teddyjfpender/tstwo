import { Blake2sChannel } from '../channel/blake2';
import { Mle } from './mle';
import { M31, P } from '../fields/m31';
import { QM31 } from '../fields/qm31';
import { box, check, unbox } from '../stark/math';
import { Layer, proveBatch } from './gkr_prover';
import { Gate, GkrBatchProof, GkrMask, partiallyVerifyBatch } from './gkr_verifier';
import { SumcheckProof } from './sumcheck';
import { UnivariatePoly } from './utils';

// The pinned GkrBatchProof has no serde implementation. This format follows
// the Rust harness's bincode tuple of the three public fields in declaration order.
export function encodeGkr(p: GkrBatchProof) {
  const bytes: number[] = [];
  const word = (x: number) => {
    bytes.push(x & 255, (x >>> 8) & 255, (x >>> 16) & 255, x >>> 24);
  };
  const felt = (v: QM31) => unbox(v).forEach(word);
  function vec<T>(xs: readonly T[], f: (x: T) => void) {
    word(xs.length);
    word(0);
    xs.forEach(f);
  }
  vec(p.sumcheckProofs, (s) => vec(s.roundPolys, (r) => vec(r.getCoeffs(), felt)));
  vec(p.layerMasksByInstance, (ms) =>
    vec(ms, (m) =>
      vec(m.columns(), ([a, b]) => {
        felt(a);
        felt(b);
      }),
    ),
  );
  vec(p.outputClaimsByInstance, (os) => vec(os, felt));
  return Uint8Array.from(bytes);
}
function dimensions(inputs: readonly Layer[]) {
  check(inputs.length, 'empty GKR batch');
  return inputs.map((l) => {
    const n = Layer.nVariables(l);
    check(n >= 1 && n <= 30, 'unsupported GKR dimension');
    if (l.type === 'LogUpGeneric' || l.type === 'LogUpMultiplicities')
      check(l.numerators.len() === l.denominators.len(), 'different column lengths');
    return n;
  });
}
export function decodeGkr(bytes: Uint8Array, inputs: readonly Layer[]) {
  const dims = dimensions(inputs),
    layers = Math.max(...dims);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const u32 = () => {
    const v = view.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const field = () => {
    const v = u32();
    check(v < P, 'noncanonical GKR element');
    return v;
  };
  const felt = () => box([field(), field(), field(), field()]);
  function vec<T>(count: number | undefined, f: (i: number) => T): T[] {
    const n = u32();
    check(u32() === 0 && (count === undefined ? n <= 4 : n === count), 'invalid GKR dimensions');
    return Array.from({ length: n }, (_, i) => f(i));
  }
  const width = (i: number) => (inputs[i]!.type === 'GrandProduct' ? 1 : 2);
  const rounds = vec(
    layers,
    (l) =>
      new SumcheckProof(
        vec(l, () => {
          const coeffs = vec(undefined, felt);
          check(!coeffs.length || !coeffs[coeffs.length - 1]!.isZero(), 'noncanonical GKR polynomial');
          return new UnivariatePoly(coeffs);
        }),
      ),
  );
  const masks = vec(inputs.length, (i) =>
    vec(dims[i]!, () => new GkrMask(vec(width(i), () => [felt(), felt()]))),
  );
  const claims = vec(inputs.length, (i) => vec(width(i), felt));
  check(pos === bytes.length, 'trailing GKR data');
  return new GkrBatchProof(rounds, masks, claims);
}
// A consumer can load the source and the distribution through different
// entry points. Rebox foreign columns before the CPU backend dispatches by
// field constructor. Local inputs stay on the zero-copy path.
function localLayer(l: Layer): Layer {
  function secure(m: Mle<QM31>) {
    if (m instanceof Mle && m.at(0) instanceof QM31) return m;
    return new Mle(m.intoEvals().map((v) => box(unbox(v))));
  }
  function base(m: Mle<M31>) {
    if (m instanceof Mle && m.at(0) instanceof M31) return m;
    return new Mle(
      m.intoEvals().map(({ value }) => {
        check(Number.isInteger(value) && value >= 0 && value < P, 'noncanonical M31 evaluation');
        return M31.from_u32_unchecked(value);
      }),
    );
  }
  if (l.type === 'GrandProduct') return { type: l.type, data: secure(l.data) };
  const denominators = secure(l.denominators);
  if (l.type === 'LogUpSingles') return { type: l.type, denominators };
  if (l.type === 'LogUpGeneric') return { type: l.type, denominators, numerators: secure(l.numerators) };
  return { type: l.type, denominators, numerators: base(l.numerators) };
}
export function proveGkr(inputs: Layer[]) {
  dimensions(inputs);
  const [proof] = proveBatch(Blake2sChannel.create(), inputs.map(localLayer));
  return encodeGkr(proof);
}
/**
 * Complete the Rust partial verifier by evaluating the supplied input MLEs.
 * Applications using committed inputs must discharge these claims through their PCS.
 */
export function verifyGkrOrThrow(
  inputs: readonly Layer[],
  bytes: Uint8Array,
  expected: readonly (readonly QM31[])[],
) {
  const p = decodeGkr(bytes, inputs);
  check(expected.length === inputs.length, 'incorrect GKR outputs');
  for (const [i, os] of p.outputClaimsByInstance.entries()) {
    check(
      os.length === expected[i]!.length && os.every((v, j) => v.equals(expected[i]![j]!)),
      'GKR output mismatch',
    );
  }
  const gates = inputs.map((l) => (l.type === 'GrandProduct' ? Gate.GrandProduct : Gate.LogUp));
  const result = partiallyVerifyBatch(gates, p, Blake2sChannel.create());
  for (const [i, layer] of inputs.map(localLayer).entries()) {
    const point = result.oodPoint.slice(-Layer.nVariables(layer));
    const actual =
      layer.type === 'GrandProduct'
        ? [layer.data.evalAtPoint(point)]
        : [
            layer.type === 'LogUpSingles' ? QM31.one() : layer.numerators.evalAtPoint(point),
            layer.denominators.evalAtPoint(point),
          ];
    check(
      actual.every((v, j) => v.equals(result.claimsToVerifyByInstance[i]![j]!)),
      'GKR input mismatch',
    );
  }
  return result;
}
export function verifyGkr(
  inputs: readonly Layer[],
  bytes: Uint8Array,
  expected: readonly (readonly QM31[])[],
) {
  try {
    verifyGkrOrThrow(inputs, bytes, expected);
    return true;
  } catch {
    return false;
  }
}
