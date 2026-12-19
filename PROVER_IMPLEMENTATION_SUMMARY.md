# Stwo compatibility and performance

## Wire compatibility

The reference is [Stwo 74525728](https://github.com/starkware-libs/stwo/tree/7452572803436df0674ab2c7c619568949757591),
the existing Git submodule revision. The wire format is the Rust proof's serde
representation using bincode 1.3.3 with fixed-width little-endian integers.
The [Rust harness](test-equivalence/stark/src/main.rs) generates and verifies
the fixtures. The [TypeScript tests](test-equivalence/stark/parity.test.ts)
compare every byte and independently verify the Rust proofs. The reverse
direction runs with `bun run parity`.

The ten STARK proofs cover the Stwo Book transcript, cyclic masks, fixed
columns, BLAKE2s, Poseidon252, duplicate queries, proof of work, nonconstant
FRI last layers and two multi-component workloads. The
[batch tests](test-equivalence/stark/batch.test.ts) also check claim binding,
changed commitments, shuffled components and malformed proofs.

| Additional Rust case | Data | Encoded size |
| --- | --- | ---: |
| Mixed Fibonacci | 32, 256, 64 and 32 rows, four columns each | 20,000 bytes |
| State machine | 128 and 64 rows with a shared LogUp relation | 13,784 bytes plus 32 bytes of claims |
| GKR | Grand product, generic LogUp, singles and multiplicities | 1,952 bytes |

Stwo stores the separate state machine sums alongside the STARK. Keep both
when transmitting a batch. At this pin, Rust's GKR proof has no serde
implementation. The GKR vector uses a local bincode tuple of round coefficients,
mask pairs and output claims, in declaration order. The harness reconstructs
the Rust proof and runs the partial verifier. TypeScript also evaluates the
input MLEs at the returned point. This API requires the inputs and trusted
output claims. A committed-input protocol must bind these evaluations to its PCS.

## TypeScript prover

The core records the AIR, interpolates and extends each component's trace,
commits to mixed-height trees, evaluates the randomized composition, samples
the polynomials and opens the quotient and FRI queries. The verifier checks
the AIR with no witness. Each component has rectangular witness columns,
cyclic masks and optional public columns. Shared column IDs require a common
height. `logLast` is at most the smaller of 10 and the minimum log height
minus two. Both sides must agree on `mixConfig` and `mixLogSize`.

LogUp draws challenges in first-use order and batches linear terms in pairs.
The last interaction column accumulates a centered prefix sum in coset order.
Verifiers check the claimed sums against the public relation terms. Pin
public commitments and endpoints independently of the incoming proof.

## CPU measurements

Linux x86-64 on AMD EPYC 9V74, Bun 1.5.0, Node.js 24.24.0 and the pinned
Rust CPU backend built in release mode. Values are medians in milliseconds
over 21 runs after three warmups. Proving includes serialization and excludes
trace construction. The TypeScript benchmarks verify each proof and compare
every byte to the matching Rust vector outside the proving timer. These are
shared-host measurements. Compare within a row, since parameters vary.

| Case | Rows × columns | Rust prove | Bun plain | Bun SIMD | Node plain | Node SIMD | Node SIMD verify |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| sheet | 16 × 3 | 0.202 | 1.391 | 1.539 | 1.017 | 0.966 | 0.963 |
| shift | 64 × 2 | 0.773 | 2.977 | 2.295 | 3.204 | 1.725 | 1.109 |
| poseidon | 16 × 5 | 38.135 | 90.525 | 87.473 | 123.098 | 123.844 | 61.625 |
| fixed | 64 × 2 | 0.725 | 3.437 | 1.663 | 2.669 | 1.399 | 0.775 |
| wide | 256 × 16 | 4.351 | 21.695 | 12.179 | 20.496 | 7.191 | 2.142 |
| tiny | 16 × 4 | 0.237 | 0.522 | 0.654 | 0.825 | 0.606 | 0.585 |
| fib | 64 × 100 | 1.036 | 4.561 | 2.501 | 4.102 | 2.181 | 1.141 |
| large | 1024 × 8 | 8.137 | 46.645 | 20.759 | 34.281 | 10.016 | 1.366 |

The large BLAKE2s case uses log blowup 2, 18 queries, log last layer bound 3
and 8 PoW bits. Its 31,392-byte proof previously took 50.824 ms on Bun vs
8.024 ms in Rust. On this run the optimized Node path takes 1.23 times the
Rust time. The portable path remains materially slower. Small proofs and
Poseidon252 see little benefit from these kernels.

The optional AssemblyScript kernels use four independent SIMD lanes for
BLAKE2s, including sparse Merkle verification, and specialized loops for circle transforms, unshifted AIR evaluation,
quotients and FRI folding. They fall back to TypeScript for unsupported layouts
or working sets over 128 MiB. Domain tables up to log size 16 are cached.
Compilation and module startup are outside the measurement.

```sh
RUNS=21 bun run bench:proof
RUNS=21 bun run bench:fast
RUNS=21 bun run bench:node:plain
RUNS=21 bun run bench:node
(cd test-equivalence/stark && RUNS=24 cargo run --release --locked)
```

The Rust command prints nanoseconds per case. Discard the first three runs
per case. Use `bun run parity` and `bun run parity:fast` for the reverse checks.

## Standalone Cairo

The TypeScript prover accepts compiled Cairo Zero in the proof layout of
`stwo-cairo` at `921797c40598babfcf1b7270e6cb559fd3f935da`. It executes the
relocatable VM, builds a memory dictionary and instruction cache, expands
opcode, memory, range, bitwise, modular, BLAKE, Poseidon and Pedersen traces,
then uses the mixed-height STARK prover with the Cairo transcript. It returns
the full claim, interaction claim and proof in JSON and bincode. Both public
commitments are recomputed from the public data and checked against the pinned
roots. Reuse a trusted preprocessing object only with the matching profile.

The [generator](packages/cairo/generate/regenerate.sh) extracts symbolic AIR
expressions and straight-line witness operations from the pinned Rust source.
The resulting compressed program is data interpreted in TypeScript. It contains
no compiled Rust, proof, trace or per-program constants. To regenerate after
`bun run cairo:setup`, install Python packages `tree-sitter==0.27.0` and
`tree-sitter-rust==0.24.2`, then run
`bash packages/cairo/generate/regenerate.sh`. The generator also trims the
nine upstream programs to the fields consumed by the VM and saves SHA-256
digests of the independent Rust VM JSON, claim JSON and length-prefixed
little-endian base columns for tests. The prover never reads test vectors.

The VM expects the all-Cairo-Stwo builtin list, start PC 0, end PC 4 and the
proof-mode stack layout. It supports the allocation hint
`memory[ap] = segments.add()`. Other Python hints and alternative runner
layouts are outside this implementation. There is no source or Sierra
compiler. The supported Cairo PCS profile uses BLAKE2s, log blowup 1 and
a constant last layer. The bundled profiles have 8 PCS PoW bits and 18
queries and are unsuitable for production. This code has not been audited.

### Standalone proof measurements

All nine full proofs were byte-identical to Rust and passed Rust verification.
Each program starts from the upstream compiled JSON. The nine proof-mode
executions, public claims and base trace columns match the Rust vectors.
The [proof digests](packages/cairo/vectors/proofs.json) record the byte
length and SHA-256 of each complete proof. The live comparison runs `cmp`
on the entire bincode and feeds the TypeScript output to Rust's verifier.
A digest check is also available on a machine with no Rust installation.

```sh
bun run cairo:build
bun run cairo:golden bitwise
# For a fresh pair of provers and independent verification, after cairo:setup
RAYON_NUM_THREADS=4 TSTWO_DISK_SCRATCH=1 bun run cairo:compare
```

The [implementation tested here](https://github.com/teddyjfpender/tstwo/tree/65d886a011f4e768db26761024626cb04e4d9c77)
won all seven non-Pedersen comparisons, totaling 116.35 s against 198.70 s
in Rust (1.71×). Rust won both canonical comparisons. Summing one cold
run of each of the nine examples gives 472.18 s for TypeScript against
399.39 s for Rust. This weights each program once and includes preparation
in every run.

The table reports single runs on a 9.7 GiB Linux host. The cold times
include public preprocessing, VM execution, witness expansion,
grinding, commitments, composition, FRI, self-checks and serialization. Each
cold measurement used a new process. The OS page cache was not flushed.
TypeScript times include process startup, input loading and shutdown. The Rust
driver starts its timer after reading the input and includes verification.
The additional byte comparison and independent verification were untimed.
Node 24.24 used four public preprocessing workers. Bun used four workers for
the Pedersen windows and transforms. Both JavaScript runtimes
used locally built AssemblyScript SIMD kernels, with a coordinator feeding
three workers for large Merkle levels. Rust used the pinned release driver
with four Rayon threads and Linux disk scratch. A Rust bitwise run without
scratch exceeded available memory. Storage strategy and disk traffic affect
the result, especially for the two cases that include the Pedersen tables.
These runs do not measure how the provers compare on a high-memory host.

| Program | TypeScript cold | Public preparation | After preparation | Rust with scratch | Proof bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bitwise | 12.57 s | 7.01 s | 5.34 s | 28.17 s | 261,798 |
| Range check 128 | 11.80 s | 6.61 s | 4.97 s | 32.71 s | 254,746 |
| Range check 96 | 12.72 s | 6.63 s | 5.87 s | 24.32 s | 252,314 |
| Add mod | 14.52 s | 7.45 s | 6.85 s | 27.93 s | 294,370 |
| Mul mod | 17.86 s | 6.39 s | 11.25 s | 30.77 s | 320,790 |
| Poseidon | 21.84 s | 8.43 s | 13.18 s | 24.90 s | 350,262 |
| All opcodes | 25.04 s | 7.12 s | 17.65 s | 29.90 s | 452,350 |
| All builtins | 180.91 s | 55.18 s | 125.41 s | 99.11 s | 640,838 |
| Pedersen | 174.93 s | 54.75 s | 119.98 s | 101.58 s | 395,282 |

Public preparation and subsequent proving exclude process startup and
shutdown. The seven Node cases use the profile without Pedersen. All builtins and
Pedersen use the canonical commitment, including all 56 Pedersen
columns. Their TypeScript runs use Bun with mapped working storage.

The all-builtins CLI spent 55.18 s preparing its public tables. After
preparation it spent 125.41 s proving. The largest remaining costs include
evaluating the Pedersen table, committing the composition, computing the
quotients and folding FRI. The latter two stages took about 18 s and 30 s.

Earlier all-builtins profiling runs used the same TypeScript-generated public
polynomials, extended columns and Merkle tree on disk. They retained only
the raw Pedersen rows with nonzero multiplicity. With this setup, parallel
Merkle hashing and packed polynomial evaluation reduced post-preparation
time from 185.41 s to 141.60 s. Sampling fell from 13.38 s to 3.75 s.
Both proofs matched Rust. The table above reports fresh runs of the final
CLI, which generates all raw rows, builds circle domains in contiguous order,
computes inverse tables on demand and parallelizes point preprocessing.

## Native reference and hybrid Cairo proof path

The [setup script](packages/cairo/native/setup.sh) uses
[stwo-cairo 921797c4](https://github.com/starkware-libs/stwo-cairo/tree/921797c40598babfcf1b7270e6cb559fd3f935da)
and [cairo-vm b1a91f92](https://github.com/lambdaclass/cairo-vm/tree/b1a91f929b5fa29a1a2e9e6990a68a1220c0c673).
The Cargo patch uses this repository's Stwo pin in place of stwo-cairo's
ca3e98f and adds dependencies for the test driver. Upstream prover algorithms
are unchanged. The backend is BLAKE2s. Inputs are compiled programs accepted
by the VM in proof mode with the all_cairo_stwo layout and built-in hints.

1. The native VM produces relocatable trace and memory records.
2. TypeScript pads builtin segments, relocates memory, interns field values,
   classifies instructions, constructs public memory and sorts the instruction cache.
3. Rust expands the Cairo witness, evaluates the component AIR and constructs
   the commitments, composition and FRI proof. It verifies the full proof.
4. TypeScript checks the program, interaction PoW, public memory LogUp,
   Merkle decommitments, quotient evaluations and FRI using Rust's trace
   dimensions. It independently encodes the inner STARK and complete proof
   from canonical serde JSON and compares both to Rust bincode.
5. The benchmark compares this result with the direct Rust path and submits
   the TypeScript binary to the native verifier. The checked-in compressed
   all-opcode fixture lets CI test the TypeScript checks without Rust.

The hybrid API still relies on the native driver. Its partial PCS check alone
does not validate the Cairo AIR. The separate standalone replay checks it.
The test inputs do not cover every Cairo program or hint. There is no Cairo
source or Sierra compiler in this package. These test parameters use 8 PCS
PoW bits, log blowup 1, 18 queries and a constant last layer. They are unsuitable
for production. The code has not been independently audited.

Use the commands in the [README](README.md). The default test preprocessing
omits Pedersen. The all-builtins test uses the canonical trace. On Linux
`CAIRO_SCRATCH` selects a private disk-backed working directory on a filesystem
with O_TMPFILE support. Allow at least 24 GiB free for the canonical run.
Without this option, the native backend needs substantial RAM. Run one
Cairo proof at a time on memory-limited machines.

### Earlier hybrid measurements

All nine adapter outputs matched Rust byte for byte after sorting the
instruction cache by address. Adapter timings are upper medians of 30
iterations after five warmups, excluding VM execution and JSON encoding.
The Rust timer includes sorting. The input length is the number of
relocatable trace entries, including the final state.

| Program | Entries | Adapter bytes | TypeScript ms | Rust ms |
| --- | ---: | ---: | ---: | ---: |
| add mod builtin | 10423 | 431052 | 6.099 | 1.547 |
| all builtins | 8208 | 308483 | 4.322 | 1.578 |
| all opcode components | 1495 | 89007 | 1.009 | 0.529 |
| bitwise builtin | 673 | 24648 | 0.229 | 0.196 |
| mul mod builtin | 10423 | 431046 | 3.722 | 1.472 |
| pedersen builtin | 873 | 34676 | 0.579 | 0.315 |
| poseidon builtin | 873 | 33631 | 0.414 | 0.256 |
| range check bits 128 builtin | 323 | 13047 | 0.107 | 0.097 |
| range check bits 96 builtin | 323 | 13047 | 0.107 | 0.092 |

Complete runs include VM execution, adaptation, proving, native verification
and serialization. The hybrid time also includes TypeScript checks. Both
paths use the same native backend with four Rayon threads and disk scratch.
These are single wall-clock runs on a shared host. The direct run came
first and can warm the file cache. They demonstrate interoperability and
resource cost, without establishing a speed advantage for either frontend.

| Program | Full bincode | Inner STARK | Rust seconds | Hybrid seconds |
| --- | ---: | ---: | ---: | ---: |
| All opcodes | 452,350 | 402,580 | 29.898 | 27.610 |
| All builtins including Pedersen | 640,838 | 619,916 | 99.107 | 90.214 |

SHA-256 of the complete Rust and TypeScript bincode for each case

- All opcodes `15d8d501399ca1b2a801827ff34cbf16545929daf2e331970e01368b29913886`
- All builtins `6fd28d754e6d2c53ef034f130a34ae834b0de90a7cf57ae1615bad21c3ff645e`
