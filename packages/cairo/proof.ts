import { type Proof, encode, decode, type Q, check, P } from '@tstwo/core/protocol';
type Felt = [[number, number], [number, number]];
type Path = { hash_witness: number[][]; column_witness: unknown[] };
type Layer = { fri_witness: Felt[]; decommitment: Path; commitment: number[] };
type State = { pc: number; ap: number; fp: number };
type Memory = [number, number[]][];
type Pointer = { id: number; value: number };
export type Segment = { start_ptr: Pointer; stop_ptr: Pointer };
export interface PublicData {
  initial_state: State;
  final_state: State;
  public_memory: {
    public_segments: Record<string, Segment | null>;
    program: Memory;
    output: Memory;
    safe_call: Memory;
  };
}
interface CairoJson {
  claim: { public_data: PublicData };
  interaction_pow: number;
  interaction_claim: unknown;
  stark_proof: StarkJson;
}
type StarkJson = {
  config: {
    pow_bits: number;
    fri_config: { log_blowup_factor: number; log_last_layer_degree_bound: number; n_queries: number };
  };
  commitments: number[][];
  sampled_values: Felt[][][];
  decommitments: Path[];
  queried_values: number[][];
  proof_of_work: number;
  fri_proof: {
    first_layer: Layer;
    inner_layers: Layer[];
    last_layer_poly: { coeffs: Felt[]; log_size: number };
  };
};
const word = (x: number) => {
  check(Number.isInteger(x) && x >= 0 && x < P, 'invalid limb');
  return x;
};
const q = (v: Felt): Q => {
  check(v.length === 2 && v[0].length === 2 && v[1].length === 2, 'invalid QM31');
  return [word(v[0][0]), word(v[0][1]), word(v[1][0]), word(v[1][1])];
};
const hash = (h: number[]) => {
  check(
    h.length === 32 && h.every((v) => Number.isInteger(v) && v >= 0 && v < 256),
    'invalid BLAKE2s digest',
  );
  return Uint8Array.from(h);
};
const path = (v: Path) => {
  check(v.column_witness.length === 0, 'unexpected column witness');
  return v.hash_witness.map(hash);
};
const layer = (l: Layer) => ({
  witness: l.fri_witness.map(q),
  hashes: path(l.decommitment),
  root: hash(l.commitment),
});

export function parseStark(s: StarkJson) {
  const f = s.config.fri_config,
    fri = s.fri_proof;
  check(Number.isSafeInteger(s.proof_of_work) && s.proof_of_work >= 0, 'unsafe nonce in JSON');
  check(fri.last_layer_poly.log_size === f.log_last_layer_degree_bound, 'wrong FRI polynomial size');
  const p: Proof = {
    config: {
      hash: 'blake2s',
      powBits: s.config.pow_bits,
      logBlowup: f.log_blowup_factor,
      logLast: f.log_last_layer_degree_bound,
      queries: f.n_queries,
    },
    roots: s.commitments.map(hash),
    samples: s.sampled_values.map((t) => t.map((c) => c.map(q))),
    paths: s.decommitments.map(path),
    values: s.queried_values.map((t) => t.map(word)),
    nonce: BigInt(s.proof_of_work),
    layers: [fri.first_layer, ...fri.inner_layers].map(layer),
    last: fri.last_layer_poly.coeffs.map(q),
  };
  return p;
}

/** Encode the inner Rust StarkProof only. Full verification also needs the outer Cairo claim. */
export function cairoStarkBytes(s: StarkJson) {
  return starkBytes(parseStark(s));
}

function starkBytes(p: Proof) {
  const bytes = encode(p);
  decode(
    bytes,
    p.config,
    p.samples.map((t) => t.map((c) => c.length)),
    p.layers.length,
  );
  return bytes;
}
// Keep JSON decoding and the canonical limb checks together. Both the
// verifier and serializer consume this same snapshot of the wire bytes.
export function readCairoProof(bytes: Uint8Array) {
  const raw: CairoJson = JSON.parse(new TextDecoder().decode(bytes));
  return { raw, proof: parseStark(raw.stark_proof) };
}
export type DecodedCairoProof = ReturnType<typeof readCairoProof>;

export function assertProgram(data: Uint8Array, proof: Uint8Array | PublicData) {
  const program = JSON.parse(new TextDecoder().decode(data)).data as string[];
  const publicData: PublicData = proof instanceof Uint8Array
    ? JSON.parse(new TextDecoder().decode(proof)).claim.public_data
    : proof;
  const words = publicData.public_memory.program;
  check(words.length === program.length && words.length > 0, 'wrong Cairo program size');
  for (const [i, [, limbs]] of words.entries()) {
    check(
      limbs.length === 8 && limbs.every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff),
      'bad program word',
    );
    const value = limbs.reduceRight((v, w) => (v << 32n) + BigInt(w), 0n);
    check(typeof program[i] === 'string' && BigInt(program[i]) === value, 'wrong Cairo program');
  }
}

// Input is the canonical serde_json emitted by the pinned driver, whose
// struct fields occur in Rust declaration order. This is intentionally not
// a parser for arbitrary JSON objects or a verifier of untrusted claims.
export function encodeNativeCairoProof(proof: Uint8Array) {
  return encodeDecodedCairoProof(readCairoProof(proof));
}

export function encodeDecodedCairoProof({ raw: p, proof }: DecodedCairoProof) {
  const stark = starkBytes(proof);
  const bytes: number[] = [];
  function u32(x: number) {
    check(Number.isInteger(x) && x >= 0 && x <= 0xffffffff, 'invalid Cairo claim word');
    bytes.push(x & 255, (x >>> 8) & 255, (x >>> 16) & 255, x >>> 24);
  }
  function u64(x: number) {
    check(Number.isSafeInteger(x) && x >= 0, 'unsafe Cairo integer');
    u32(x % 2 ** 32);
    u32(Math.floor(x / 2 ** 32));
  }
  function encodeField(value: unknown, key: string, parent: string) {
    // The three contexts wrap an optional Claim. The output segment is
    // mandatory, all other public segments and builtin claims are optional.
    if (
      parent === 'builtins' ||
      (parent === 'public_segments' && key !== 'output') ||
      (parent.endsWith('_context') && key === 'claim')
    ) {
      bytes.push(value === null ? 0 : 1);
      if (value === null) return;
    }
    if (typeof value === 'number') {
      u32(value);
      return;
    }
    if (Array.isArray(value)) {
      // All other arrays are fixed tuples (QM31, u256 or memory entries).
      if (parent === 'opcodes' || parent === 'public_memory' || key === 'log_ranges') u64(value.length);
      for (const item of value) encodeField(item, '', key);
      return;
    }
    check(value !== null && typeof value === 'object', 'invalid Cairo claim');
    for (const [k, v] of Object.entries(value)) encodeField(v, k, key);
  }
  encodeField(p.claim, 'claim', '');
  u64(p.interaction_pow);
  encodeField(p.interaction_claim, 'interaction_claim', '');
  const bincode = new Uint8Array(bytes.length + stark.length);
  bincode.set(bytes);
  bincode.set(stark, bytes.length);
  return { stark, bincode };
}

export const feltJson = ([a, b, c, d]: Q): Felt => [
  [a, b],
  [c, d],
];
export function starkJson(p: Proof): StarkJson {
  const c = p.config;
  const decommit = (hashes: Uint8Array[]) => ({
    hash_witness: hashes.map((h) => Array.from(h)),
    column_witness: [],
  });
  const layers = p.layers.map((l) => ({
    fri_witness: l.witness.map(feltJson),
    decommitment: decommit(l.hashes),
    commitment: Array.from(l.root),
  }));
  return {
    config: {
      pow_bits: c.powBits,
      fri_config: {
        log_blowup_factor: c.logBlowup,
        log_last_layer_degree_bound: c.logLast,
        n_queries: c.queries,
      },
    },
    commitments: p.roots.map((h) => Array.from(h)),
    sampled_values: p.samples.map((t) => t.map((col) => col.map(feltJson))),
    decommitments: p.paths.map(decommit),
    queried_values: p.values,
    proof_of_work: Number(p.nonce),
    fri_proof: {
      first_layer: layers[0]!,
      inner_layers: layers.slice(1),
      last_layer_poly: { coeffs: p.last.map(feltJson), log_size: c.logLast },
    },
  };
}
