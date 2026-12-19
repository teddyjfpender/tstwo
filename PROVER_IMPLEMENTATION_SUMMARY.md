# Stwo compatibility and performance

## Wire compatibility

The reference is [Stwo 74525728](https://github.com/starkware-libs/stwo/tree/7452572803436df0674ab2c7c619568949757591),
the existing Git submodule revision. The wire format is the Rust proof's serde
representation using bincode 1.3.3 with fixed-width little-endian integers.
The [Rust harness](test-equivalence/stark/src/main.rs) generates and verifies
the fixtures. The [TypeScript tests](test-equivalence/stark/parity.test.ts)
compare every byte and independently verify the Rust proofs. The reverse
direction runs with `bun run parity`.

Eight proofs total 110,767 bytes. They exercise the Stwo Book transcript,
shifted masks, a fixed public column, two channels, multiple trace widths,
duplicate queries, proof of work and constant and nonconstant FRI final layers.
The tests also check malformed encodings, changed commitments and samples,
invalid openings, incorrect parameters, FRI mutations and invalid traces.

## Supported API

Use the top-level exports from `@tstwo/core`. The TypeScript path records a
polynomial AIR, interpolates and extends the trace with circle FFTs, commits
to it, evaluates the randomized composition and out-of-domain samples,
then opens the quotient and FRI queries. Verification uses the supplied AIR,
configuration and proof bytes without the witness.

One component can use multiple constraints over a common power-of-two trace
height, including cyclic masks and fixed columns. The degree bound must cover
each expression. Set `logLast` between zero and `min(10, logSize - 2)`.
The channel defaults to BLAKE2s. Both sides must agree on `mixLogSize`.

The end-to-end API does not yet support arbitrary mixed-height components,
interaction trees for LogUp or GKR, or the full Cairo pipeline. The fixtures
establish compatibility for the cases tested. They do not establish parity
with every Rust API or newer upstream revisions. This implementation has not
been independently audited. The small test parameters are unsuitable for
production.

## Timings

Linux on AMD EPYC 9V74, Bun 1.5.0 and a release build of the pinned Rust CPU
prover. Times are milliseconds per proof, using the upper median of 12 measured
TypeScript runs after three warmups. Rust uses the median of 12 measured runs
after three warmups. Both proving times include serialization. TypeScript
verification includes proof decoding. Trace construction is outside the timer.

| Case | Rows × witness columns | Bytes | Rust prove | TS prove | TS verify |
| --- | ---: | ---: | ---: | ---: | ---: |
| sheet | 16 × 3 | 2,468 | 0.186 | 1.393 | 1.020 |
| shift | 64 × 2 | 9,080 | 0.732 | 5.338 | 5.125 |
| poseidon | 16 × 5 | 7,399 | 36.358 | 83.610 | 41.790 |
| fixed | 64 × 2 | 7,556 | 0.715 | 3.096 | 1.191 |
| wide | 256 × 16 | 42,760 | 4.263 | 27.567 | 7.362 |
| tiny | 16 × 4 | 3,128 | 0.199 | 0.588 | 0.942 |
| fib | 64 × 100 | 6,984 | 1.023 | 5.981 | 0.991 |
| large | 1,024 × 8 | 31,392 | 8.024 | 50.824 | 4.397 |

Parameters vary by case. Compare implementations within each row. The large
case uses BLAKE2s, log blowup 2, 18 queries, log last layer bound 3 and 8 PoW bits.

```sh
RUNS=12 bun run bench:proof
(cd test-equivalence/stark && RUNS=15 cargo run --locked --release)
bun run bench
```

The Rust harness reports individual nanosecond samples. The TypeScript benchmark
compares each result with the pinned proof outside the timed section. Use
`CASE=large` to select just the largest trace in the TypeScript benchmark.

The M31 multiplication microbenchmark improved from 3.34 million to 45.36
million operations per second versus aac356a6, using the same checksum loop
and the median of five alternating process runs per version. Both checksums
were 1721100304. The previous examples simulated proving, so they provide
no valid baseline for an end-to-end proof speedup.
