# Browser proving

The browser modules run without npm dependencies. The protocol implementation and
local hash and curve code are experimental and unaudited. The fixture parameters
are for interoperability testing only. The public-table curve arithmetic is
variable time. Avoid using it for secret keys.

## Build and run

Run `bun install --frozen-lockfile` and `bun run build:browser`. Serve
`kernels/target/browser` from HTTPS or localhost. Use `core/src/compact.js`
for STARKs, `core/index.js` for the larger API including GKR, or
`cairo/browser.js` for the supported compiled Cairo programs. For optional SIMD
run `bun run build:kernels` and serve `kernels/target/stwo.wasm` alongside the modules.
Use a dedicated module worker for CPU-heavy proofs. Instantiate the prover once
per worker. Keep the inputs and AIR immutable until the promise settles.

```js
import { createProver, enableProverKernels, verifyOrThrow } from './core/src/compact.js';

enableProverKernels(new Uint8Array(await (await fetch('./stwo.wasm')).arrayBuffer()));
const prover = await createProver();
try {
  const air = {
    logSize: () => 4,
    maxConstraintLogDegreeBound: () => 5,
    evaluate(row) {
      const x = row.nextTraceMask();
      row.addConstraint(x.mul(x).sub(row.nextTraceMask()));
    }
  };
  const x = Uint32Array.from({ length: 16 }, (_, i) => i);
  const config = { powBits: 5, logBlowup: 1, queries: 3, logLast: 0, mixLogSize: true };
  const bytes = await prover.prove(air, [x, x.map(i => i*i)], config);
  verifyOrThrow(air, bytes, config);
} finally {
  prover.close();
}
```

For LogUp, retain both fields returned by `await prover.proveBatch(...)`.
For Cairo, import `createCairoProver`, `enableProverKernels` and
`checkCairoExecution` from the Cairo module. The first argument to
`createCairoProver` selects the Pedersen profile. Reuse a worker for repeated
proofs with the same profile. The first call prepares public columns and the tree.
The worker retains these until `close()`. See [the worker test](bench/cairo-browser.mjs)
for an execution, replay and complete bincode comparison. The ordinary profile
requires several GiB. The much larger canonical Pedersen profile remains untested
in browsers and may exceed browser limits. Existing Cairo hint restrictions apply.

## Dispatch and limits

The synchronous API and the async prover run the same protocol schedule.
The async backend uses WebGPU for batches of circle interpolation and extension,
BLAKE2s commitment trees and FRI trees. Interpolation and extension share one
submission and readback. Each tree stays on the GPU through its final level.
The host reads back levels for openings and coefficients for sampling.
AIR evaluation, interaction, quotient computation, FRI arithmetic, Poseidon hashing,
grinding and verification still use CPU or WASM. There is no full-proof GPU residency.

The default threshold is 65,536 leaves or extended words. This is a heuristic.
Adjust `threshold` after measuring the device. Known software adapters, unsupported
shapes, device-limit overflows, small jobs and mapped storage use the CPU.
With `required: true`, missing devices and GPU errors throw. Individual ineligible
jobs still use the CPU. Inspect `prover.stats` to confirm dispatch.
One instance accepts one proof at a time. Closing destroys the GPU resources.
Use an independent verifier with verifier-owned statement data.

## Reproduce

- `bun run parity` regenerates Rust vectors and verifies TypeScript output. Initialize
  the pinned submodule first. `bun run parity:fast` checks the WASM path.
- `bun run test:browser` checks ten pinned Rust proofs and the separate claims.
  Install the matching browser with `node_modules/.bin/playwright-core install chromium`.
  Set `SOFTWARE=1` to exercise SwiftShader or `CPU_ONLY=1 ENGINE=firefox` for CPU parity.
- `bun run test:browser:cairo` measures a cold and a warm Chromium worker proof.
  Set `GPU=1` to require WebGPU. The default uses WASM.
- `LOG=14 RUNS=9 bun run bench:device` compares WASM against hybrid WebGPU on
  the same 8-column trace. It checks each proof. Set `BROWSER_PATH` for a local
  browser executable. Inspect the reported adapter before interpreting timings.
- `RUNS=31 bun run bench:compare b034c82` compares Node bundles against the
  historical baseline with the same SIMD kernel and fixtures. Use a checkout
  containing the base commit. `node bench/size.mjs` reports physical line counts.

## Measurements

[Raw samples](bench/measurements/compact.json) came from a shared AMD EPYC 9V74
runner using Node 24.24.0. Five warmups, 31 timed proofs per version, alternating
order. Each proof was verified and compared with Rust outside the timer.
Rust release medians use 21 separate runs of the repository reference driver.
Rust includes its own serialization and setup. Its runs overlapped other validation
work, so use them only as context. Times are milliseconds.

| Fixture | Base SIMD | PR SIMD | Base / PR | Rust |
|---|---:|---:|---:|---:|
| Sheet | 3.308 | 2.521 | 1.31× | 0.316 |
| Shift | 4.589 | 4.643 | 0.99× | 1.748 |
| Poseidon | 257.551 | 120.975 | 2.13× | 85.830 |
| Fixed | 2.320 | 2.181 | 1.06× | 2.070 |
| Wide | 11.083 | 12.362 | 0.90× | 11.555 |
| Tiny | 1.149 | 1.062 | 1.08× | 0.402 |
| Fibonacci | 4.533 | 4.967 | 0.91× | 2.047 |
| Large | 19.013 | 19.062 | 1.00× | 17.813 |

The geometric mean of speed ratios is 1.13×. Wide and Fibonacci exceeded the
5% regression budget in this run. The 10× goal remains open. No physical GPU
was available. On Chromium SwiftShader, the 8,192-row benchmark produced 53,400
identical bytes. Three timed runs after two warmups gave medians of 330.1 ms
for SIMD and 897.3 ms for hybrid WebGPU. This measures software emulation only.

The compact STARK graph contains 6,575 TypeScript lines. Adding the browser
Cairo graph brings it to 8,766 unique TypeScript lines, or 8,979 with the 213-line
AssemblyScript source. Counts include comments, blank lines, WGSL and Hades
constants. They exclude generated outputs, embedded schedule data, tests, build
scripts and the optional legacy and GKR surface. The full implementation grew
from 24,637 to 25,209 lines. Existing APIs and tests remain available.

## Cairo memory

The public tree has 2²⁵ leaves. Workers now reduce bounded batches into level
20 and retain only levels 0 through 20. Missing siblings below level 20 are
reconstructed from immutable extended columns when the proof opens a path.
This retains about 64 MiB of digests instead of 2 GiB. The optimization applies
only to the reusable Cairo public tree. A test checks the root and every requested
opening against the full tree across different retention depths and partitions.

In two single Node bitwise runs before and after this change, RSS at public
preparation fell from 2,861 to 924 MiB and final RSS from 3,700 to 1,761 MiB.
Total elapsed times were 27.14 and 34.06 seconds respectively on a shared
runner. Memory readings are stage samples, not peak allocations. Both proofs
matched the pinned 261,798-byte bincode digest. The comparison is too noisy
to infer a latency gain.

The final Chromium worker replay with SIMD produced the same bincode digest
in 57.59 s cold and 14.33 s warm. Both proofs passed execution checks. This is
one pair under shared load. The cold timing includes generating public data
and excludes worker startup, module loading and WASM compilation. Reuse only
applies to repeated proofs on the same public profile.
