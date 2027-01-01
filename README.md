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
WebAssembly SIMD acceleration is optional. The standalone Cairo path executes compiled programs, expands the witness and
proves in TypeScript. Rust provides a separate interoperability oracle. See the [compatibility and performance report](PROVER_IMPLEMENTATION_SUMMARY.md)
for measured results and limitations.

**[Run the browser benchmarks](https://tstwo-benchmarks.vercel.app)** to compare
single-lane SIMD, parallel SIMD and hardware WebGPU as inputs grow.
Run nine workloads across 88 selectable input sizes in the C VM compiled to
WebAssembly. Start with a [three-size Fibonacci sweep](https://tstwo-benchmarks.vercel.app/?sweep=fib&max=131072).
Every chart starts empty and fills with measurements from the current tab.
Large inputs use multiple independently verified proofs per run.
The lab also includes three Bitwise sweeps and seven standard Cairo Zero
programs with pinned Rust references. Each browser result undergoes independent
TypeScript replay before it appears.
See the [benchmark app guide](packages/app/README.md) to run it yourself.

For browser proving, start with the [WebGPU and SIMD worker setup](BROWSER.md#cairo-browser-acceleration).
The [hardware results](BROWSER.md#hardware-webgpu-measurements) compare each
backend against its previous implementation on the same machine.

## Workspace entry points

Bun loads the workspace packages directly from source after
`bun install --frozen-lockfile`. For Node ESM, run `bun run build:core` to
generate JavaScript and declarations for all five core entry points.
They share one kernel registry. The Cairo frontend is a TypeScript workspace.

| Entry point | Use |
| --- | --- |
| `@tstwo/core` | Compact API plus field arithmetic, GKR and the Fibonacci example |
| `@tstwo/core/compact` | STARK proving and verification, WebGPU and optional SIMD workers |
| `@tstwo/core/verify` | Single and batch STARK verification without a WebGPU dependency |
| `@tstwo/core/protocol` | Low-level helpers for frontends that supply their own transcript, statement and AIR checks |
| `@tstwo/core/protocol/webgpu` | Device scheduling for frontends that own immutable public tables |
| `@tstwo/cairo` | Cairo VM, witness generation, standalone proving and the native driver |
| `@tstwo/cairo/browser` | Browser prover and execution verifier |

Use `bun run test:exports` after building core to check the declarations
with TypeScript's Bundler and NodeNext resolvers and run a proof through
Node's ESM loader. Run `bun run build:browser` before bundling
`@tstwo/cairo/browser` to generate its public schedule. This also produces
standalone modules for [direct browser delivery](BROWSER.md#build-and-run).
Install SIMD kernels in the same worker and module as the prover. Each
independently built browser bundle has its own kernel state.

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

### Standalone TypeScript

The [standalone prover](packages/cairo/prove.ts) takes compiled Cairo Zero JSON in
the pinned `all_cairo_stwo` proof layout. Use Bun to build the local
AssemblyScript kernels and Node bundle. No Rust toolchain or native prover is
required. The bundled test profiles use deliberately low security parameters.
Use them only for interoperability tests.

```sh
bun run cairo:build
bun run cairo:standalone packages/cairo/test-params.json compiled.json proof.bin
```

After the build, `bun run cairo:golden` regenerates the bitwise proof and
checks its complete bincode length and SHA-256 against the pinned Rust output.
Pass fixture names from [proofs.json](packages/cairo/vectors/proofs.json)
to select other programs. This check needs no Rust installation.

Node uses four workers by default for public columns. Both CLIs distribute
large Merkle levels across three hashing workers and a coordinator by default.
Set `CAIRO_WORKERS=1` to disable both forms of parallelism. Append additional input/output
pairs to reuse preprocessing within a single process. A `.bin` suffix selects
full Rust bincode, other suffixes select CairoProof JSON. Output files are
created exclusively.

For programs without Pedersen or active sequence columns at log sizes 21–24,
build the [browser public archive](BROWSER.md) once and share it with the
CLI. Each process reads a 4 MiB index, then authenticates the pages needed
for each proof. Leave `PUBLIC_ARCHIVE` unset for full preprocessing.

```sh
bun run build:public
PUBLIC_ARCHIVE=kernels/target/public.bin bun run cairo:standalone packages/cairo/test-params.json compiled.json proof.bin
```

Use the canonical public table for Pedersen and the all-builtins case. The
Bun command maps large arrays and Merkle levels into a private temporary
directory. Allow at least 24 GiB of free disk space per proof. Scratch may
contain witness-derived data. Use a trusted local filesystem.

```sh
CAIRO_SCRATCH="$PWD" bun run cairo:mapped packages/cairo/test-params-all.json compiled.json proof.bin
```

The [module](packages/cairo/index.ts) exports `executeCairo`, `adaptCairo`,
`expandWitness`, `preprocess`, `proveCairoStandalone` and `checkCairoExecution`.
The last re-executes the program and checks a JSON proof against the derived
statement and AIR. Pass trusted `{powBits, queries, pedersen}` parameters.
The VM supports the reference layout and the segment allocation hint. It
rejects other executed hints. See the [report](PROVER_IMPLEMENTATION_SUMMARY.md)
for coverage, resource usage and limitations.

### Independent Rust comparison

The following commands require the pinned native reference. The compare
command generates two proofs, compares every byte and feeds the TypeScript
binary into the Rust verifier. With no case names it runs all nine programs.

```sh
bun run cairo:setup
bun run cairo:build
RAYON_NUM_THREADS=4 TSTWO_DISK_SCRATCH=1 bun run cairo:compare bitwise
```

The older hybrid path remains available for comparison.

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

## Where to change the prover

The [core prover](packages/core/src/stark/prover.ts) emits [jobs](packages/core/src/stark/plan.ts)
in protocol order. The [verifier](packages/core/src/stark/verify.ts) reconstructs
the transcript and checks the constraints and openings. The [Cairo frontend](packages/cairo/prove.ts)
supplies its own statement and [witness columns](packages/cairo/witness.ts)
through the [protocol API](packages/core/src/protocol.ts).

To tune an FFT, follow a `transform` job to the [SIMD adapter](packages/core/src/stark/packed-domain.ts)
and [WASM kernel](kernels/transform.asc), or the [WebGPU scheduler](packages/core/src/stark/webgpu.ts)
and [shader passes](packages/core/src/stark/tiles.ts). Check [domain arithmetic](packages/core/test/stark/domain.test.ts)
and [GPU dispatch](packages/core/test/gpu-queue.test.ts), then use `bun run test:kernels`
and `bun run test:browser` to compare proofs against the pinned vectors.

## License

[MIT](LICENSE.md)

## Migration on the compact prover branch

Use a `Uint32Array` per column, an `Air` evaluator and the prove or verify functions above.
The separate framework component, polynomial wrappers, legacy FFT, generic CPU and SIMD column backends and greeting exports have been removed.
The GKR API, field types and Fibonacci evaluator remain. See the [spreadsheet](test-equivalence/stwo-examples-equivalence/typescript-examples/05_proving_an_air.ts) for a complete proof.
