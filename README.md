<div align="center">

![TStwo](./public/images/tstwo.png)

<a href="https://github.com/teddyjfpender/tstwo/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/teddyjfpender/tstwo/ci.yml?style=for-the-badge" height="30"></a>
<a href="https://codecov.io/gh/teddyjfpender/tstwo"><img src="https://img.shields.io/codecov/c/github/teddyjfpender/tstwo?style=for-the-badge&logo=codecov" height="30"/></a>
<a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-brightgreen.svg?style=for-the-badge" alt="License" height="30"></a>
</div>

<div align="center">
  <h1>TStwo</h1>
</div>

TStwo implements a Circle STARK prover and verifier in TypeScript. It targets the
[Stwo revision pinned by this repository](https://github.com/starkware-libs/stwo/tree/7452572803436df0674ab2c7c619568949757591).
The TypeScript core proves and verifies mixed-height components and LogUp
with BLAKE2s or Poseidon252. Separate GKR APIs handle product and lookup layers.
WebAssembly SIMD acceleration is optional. The Cairo frontend runs in TypeScript
and uses a native VM and Cairo prover. See the [compatibility and performance report](PROVER_IMPLEMENTATION_SUMMARY.md)
for measured results and limitations.

## Prove a constraint

This small example checks that each row satisfies `a * b + a = c`. Its parameters
are for interoperability tests only. The implementation has not been audited.

```ts
import { prove, verify, traceCommitment, type Air } from '@tstwo/core';

const air: Air = {
  logSize: () => 4,
  maxConstraintLogDegreeBound: () => 5,
  evaluate(row) {
    const a = row.nextTraceMask();
    const b = row.nextTraceMask();
    const c = row.nextTraceMask();
    row.addConstraint(a.mul(b).add(a).sub(c));
  },
};
const trace = [[1, 7], [5, 11], [6, 84]].map(values => {
  const column = new Uint32Array(16);
  column.set(values);
  return column;
});
const options = {
  powBits: 5, logBlowup: 1, queries: 3, logLast: 0,
  mixLogSize: true, traceRoot: traceCommitment(trace, 1),
};
const proof = prove(air, trace, options);
if (!verify(air, proof, options)) throw new Error('Invalid proof');
```

Supply columns of canonical M31 elements in Stwo's bit-reversed circle order.
Each call to `nextTraceMask()` or `nextMask(offsets)` consumes one column.
Offsets refer to cyclic rows in coset order. The [test cases](test-equivalence/stark/cases.ts)
show shifted masks, public columns, wide Fibonacci traces and channel selection.

The verifier supplies the AIR and options independently. Without `traceRoot`,
verification checks the AIR against the trace commitment in the proof. To bind
the proof to a specific commitment, supply the expected root from a trusted source.
For `row.preprocessed(id)`, pass public columns in first-use order as the fourth
argument to `prove` and pin their `preprocessedRoot` in both calls. Use
`verifyOrThrow` for diagnostics. Select `hash: 'poseidon252'` for Poseidon252
and use the same channel when computing roots.

## Mixed heights, LogUp and GKR

Use `proveBatch(airs, columns, options, publicColumns)` and
`verifyBatchOrThrow(airs, batch, options)`. Each component has its own
power-of-two height. Concatenate witness columns in component order and
provide shared public columns once, in first-use order. Keep both
`batch.proof` and `batch.claimedSums` for verification.

Use `row.addRelation(id, values, multiplicity)` with linear expressions.
Relation names select shared challenges. The verifier supplies the expected
net public fractions through `options.publicLookups`. The default is an
empty sum. See [the two-coordinate state machine](test-equivalence/stark/batches.ts)
for a complete example. The verifier must choose the expected endpoints.

For a standalone GKR batch, pass layers to `proveGkr(inputs)` and supply
both the input multilinear extensions and independently expected outputs
to `verifyGkrOrThrow(inputs, bytes, expected)`. See the
[round-trip tests](test-equivalence/stark/batch.test.ts).

## Cairo

The [Cairo frontend](packages/cairo/index.ts) accepts compiled Cairo program
JSON in the pinned VM's proof mode. It calls the native VM, adapts the trace
and memory in TypeScript, then invokes the pinned native Cairo prover. It
compares the TypeScript encoding of the full proof against Rust, checks the
public lookup sum and verifies the PCS openings and FRI in TypeScript. The
native verifier checks the Cairo AIR. This requires Bun, Rust nightly,
Git and substantial memory or disk scratch. See the [report](PROVER_IMPLEMENTATION_SUMMARY.md)
for exact pins, memory requirements and benchmark scope.

```sh
bun run cairo:setup
bun run cairo:bench --frontend-only
RAYON_NUM_THREADS=4 CAIRO_SCRATCH="$PWD" bun run cairo:bench
RAYON_NUM_THREADS=4 CAIRO_SCRATCH="$PWD" CAIRO_CASE=test_prove_verify_all_builtins \
  CAIRO_PARAMS=packages/cairo/test-params-all.json bun run cairo:bench
bun run cairo:prove compiled.json packages/cairo/test-params.json proof.json
```

Use a `.bin` output name for full bincode. Supply your own trusted PCS parameters,
preprocessed commitment and public data to `verifyCairoOrThrow` when checking a
JSON proof. The included parameters are deliberately small for testing.

## Build and test

```sh
bun install --frozen-lockfile
bun run build
bun run lint
bun run test
bun run coverage
bun run bench:proof
bun run bench:fast
bun run bench:node:plain
bun run bench:node
```

The normal tests use the checked-in vectors. To regenerate them with Rust, check
for changes and verify fresh TypeScript proofs through Rust, start from a clean
checkout with rustup installed.

```sh
git submodule update --init rust-reference/stwo
rustup toolchain install nightly-2025-04-06 --profile minimal
bun run parity
bun run parity:fast
```

To enable the optimized prover in an application, run `bun run build:kernels`,
then call `enableProverKernels(bytes)` with the trusted bytes of
`kernels/target/stwo.wasm`. Call `disableProverKernels()` to restore the
portable path. Keep the module under application control.

Use `bun run dev` for the app. The core build emits JavaScript and declarations
in `packages/core/dist`.

## License

[MIT](LICENSE.md)
