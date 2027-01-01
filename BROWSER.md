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

## Cairo browser acceleration

On the [measured Apple silicon machine](#hardware-webgpu-measurements),
hardware WebGPU with four or eight WASM SIMD lanes gave the fastest
all-opcode proofs. The lanes handle CPU work such as lookup generation alongside
the GPU. The default prover uses hardware WebGPU when available and
falls back to CPU execution when it detects a software adapter. Measure
the combination on the target device before choosing a worker count.

The [Cairo VM C harness](https://github.com/teddyjfpender/cairo-vm-c/pull/50)
uses the same verifier and accepts VmOutput directly at the proving boundary.
Supply compiled JSON to the independent verifier. Only accept a proof after
checking it against the intended program and public statement.

Build with `STWO_THREADS=1 bun run build:kernels` and `bun run build:browser`.
Serve the browser directory from an isolated origin (COOP same-origin,
COEP require-corp). For this example, serve `threads.wasm`, a supported
non-Pedersen `compiled.json` and the following dedicated module worker at
the root of that directory.

```js
import {
  checkCairoExecution, createCairoProver, enableParallelKernels, disableProverKernels,
} from './cairo/browser.js';
const bytes = new Uint8Array(await (await fetch('./threads.wasm')).arrayBuffer());
const program = new Uint8Array(await (await fetch('./compiled.json')).arrayBuffer());
await enableParallelKernels(bytes, './core/src/stark/lane-worker.js', 8);
let prover;
try {
  prover = await createCairoProver(false);
  const { json, bincode } = await prover.prove(program);
  checkCairoExecution(program, json, { powBits: 8, queries: 18, pedersen: false });
  postMessage(bincode);
} finally {
  prover?.close();
  disableProverKernels();
}
```

The count includes the coordinator. Choose 2, 4 or 8. The coordinator
blocks on Atomics.wait and must run off the UI thread. Use stwo.wasm on
non-isolated origins. The parallel arena starts at 4,097 pages. Workers
share scratch space, so give each independent session its own coordinator.
Discard a failed session. Reusable memory can contain prior inputs.
Terminate workers between trust domains.

### Cold proofs with a local public archive

Run `bun run build:public` after building the kernels. This regenerates
`kernels/target/public.bin` from the public tables and checks the pinned
non-Pedersen commitment. It contains no witness, transcript or proof data.
The 244 MiB archive is an optional deployment asset. With a local File or
Blob called `archive`, replace the prover constructor in the worker above with

```js
prover = await createCairoProver(false, {
  async readPublic(offset, length) {
    return new Uint8Array(await archive.slice(offset, offset + length).arrayBuffer());
  },
});
```

The first proof loads a 4 MiB index and reconstructs the public root. The
four largest extended columns occupy 240 MiB in the archive. The prover
reads them one authenticated 1,920-byte page per distinct queried subtree
and releases the pages after each proof. With 18 queries this takes at most
34,560 bytes of page data. The retained public data includes about 32 MiB
of smaller inputs, 95 MiB of their coefficients and extensions, and 8 MiB
of tree digests. These figures exclude proof scratch space. A failed index
check leaves the worker ready to retry with a new read. The reader must
return the exact requested range. A remote range server can observe query
positions and adds network latency. Prefer local storage.
Use ordinary preprocessing for Pedersen or any program that reads sequence
columns at log sizes 21–24. A separate frontier cannot be supplied with a reader.

To measure independent cold proofs, point `BROWSER_PATH` at Chromium and run

```sh
STWO_THREADS=1 bun run build:kernels
bun run build:browser
bun run build:public
for i in 1 2 3; do
  for fixture in bitwise all_opcode_components; do
    PUBLIC_ARCHIVE=kernels/target/public.bin CASE=$fixture LANES=8 RUNS=1 TRACE=1 node bench/cairo-browser.mjs
  done
done
```

[Fresh worker measurements](bench/measurements/cairo-cold.json) in Chromium
137 with eight SIMD lanes on shared Linux, using 18 queries and 8 PoW bits.

| Fixture | Earlier cold, generated locally | Paged cold runs | Paged median |
|---|---:|---:|---:|
| Bitwise | 36.19 s | 6.98, 6.99, 9.22 s | 6.99 s |
| All opcode components | 46.77 s | 25.07, 19.62, 22.35 s | 22.35 s |

The timer surrounds the first `prove()` call in each fresh browser process,
including 4,228,864 bytes read through locally served ranges. It excludes
building the archive, browser and worker startup, WASM initialization and
independent verification. All six proofs passed execution checks and matched
the Rust bincode length and SHA-256. The prior column is a single sample.
Shared load varied, with a separate eight-lane bitwise trial taking 11.82 s.
These are CPU measurements and do not guarantee a ten-second deadline.

To try the accelerated path on a real device with the same archive, run

```sh
PUBLIC_ARCHIVE=kernels/target/public.bin CASE=all_opcode_components \
  LANES=8 GPU=1 HARDWARE=1 RUNS=3 node bench/cairo-browser.mjs
```

The benchmark rejects software adapters in this mode. Omit both `GPU` and
`HARDWARE` to time the same fixture on CPU only.

### Scaling by program size and execution

Run the three build commands above, then choose a workload. These commands
write one JSON record per proof, with first and subsequent calls separated.

```sh
export PUBLIC_ARCHIVE=kernels/target/public.bin LANES=8 RUNS=2
bun run bench:cairo:scaling > scaling.jsonl
bun run bench:cairo:scaling all_opcode_components bitwise-iterations-4096
SHAPES_ONLY=1 bun run bench:cairo:scaling
```

Each case starts a fresh Chromium process. The sizing pass runs outside the
browser. The timed worker receives only the program. The harness checks each
execution and records verification time separately. The seven pinned programs
must match the Rust bincode size and SHA-256. The seven generated variants
have no Rust vectors. They must verify and produce the same bytes by length
and SHA-256 on repeat. Pedersen and all_builtins require the separate, larger
Pedersen profile and are excluded from this browser suite.

Use the 52-word bitwise program as the control. It runs 50 loop iterations.
The iterations cases change its loop count in place. The words cases append
unexecuted zero words to public memory. The linear cases insert two-word
`ap += 0` instructions before the final return. Comparing words and linear
at the same size isolates the added cost of executing the extra instructions
from the cost of committing a larger program. Serialized JSON sizes also vary.

- Words count compiled field elements. Steps include the final VM trace row.
- Padded rows sum component heights. Trace cells sum height times trace width.
  Interaction cells count the four base-field columns for each lookup batch
  at the component height. Neither count includes the public tree, polynomial
  extensions or scratch memory.
- The largest component is ranked by trace cells. Stage timings include
  computation since the previous progress event. The interaction stage is
  separate from the preceding lookup generation stage.

[Raw scaling results](bench/measurements/cairo-scaling.json) from a shared
Linux runner with eight WASM lanes at revision `b9e7fbf`. Each row is a single
cold/warm pair. Timing varies with host load, which included compilation
during some samples. These are exploratory observations. The subsequent
arithmetic and FFT changes were measured separately on all_opcode_components.

| Case | Words | Steps | Trace M cells | Interaction M cells | Cold s | Warm s | Proof bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| all_opcode_components | 1,333 | 1,495 | 18.81 | 40.84 | 22.88 | 21.53 | 452,350 |
| range_check_bits_96 | 41 | 323 | 1.80 | 7.12 | 9.28 | 5.19 | 252,314 |
| range_check_bits_128 | 41 | 323 | 1.80 | 7.12 | 9.10 | 5.13 | 254,746 |
| add_mod | 345 | 10,423 | 2.16 | 7.45 | 10.88 | 6.89 | 294,370 |
| mul_mod | 345 | 10,423 | 2.20 | 7.52 | 10.09 | 12.91 | 320,790 |
| poseidon | 58 | 873 | 3.56 | 9.13 | 31.42 | 17.10 | 350,262 |
| bitwise | 52 | 673 | 1.81 | 7.14 | 8.49 | 4.33 | 261,798 |
| bitwise-iterations-1 | 52 | 36 | 1.79 | 7.12 | 6.57 | 6.44 | 251,690 |
| bitwise-iterations-512 | 52 | 6,679 | 2.06 | 7.35 | 9.27 | 7.78 | 259,226 |
| bitwise-iterations-4096 | 52 | 53,271 | 3.98 | 9.06 | 17.35 | 14.14 | 260,426 |
| bitwise-words-1024 | 1,024 | 673 | 1.81 | 7.14 | 8.15 | 6.52 | 301,250 |
| bitwise-words-8192 | 8,192 | 673 | 1.84 | 7.17 | 9.25 | 4.84 | 557,286 |
| bitwise-linear-1024 | 1,024 | 1,159 | 1.84 | 7.16 | 7.51 | 7.79 | 289,406 |
| bitwise-linear-8192 | 8,192 | 4,743 | 2.04 | 7.33 | 12.85 | 7.42 | 567,726 |

The all-opcode case has 1,495 VM steps, but the 16-column XOR table at
height 2²⁰ accounts for 16,777,216 trace cells. Its eight lookup batches
add another 33,554,432 interaction cells. By comparison, the 53,271-step
bitwise loop has under four million trace cells in total. To compare scaling,
group by component mix and padded height before using steps as a predictor.

CI checks the Rust digest for three cold four-lane all-opcode proofs and one warm repeat.
The scheduled prover workflow saves the full four-lane sweep on Linux and
macOS in `results/cairo-scaling.jsonl`. Timings are diagnostic and the checks
enforce correctness without a speed threshold on shared runners.

### Comparing two builds

Build each revision's browser modules and kernels together. From the
workspace root, use a temporary directory for the comparison revision.
The commands below use [PR #71](https://github.com/teddyjfpender/tstwo/pull/71)
as the baseline. Set `BROWSER_PATH` to the same Chrome or Chromium executable
for all runs.

```sh
baseline=$(mktemp -d)
git archive 0ae6e8181c445eb5403647a149bb5a18e94df056 | tar -x -C "$baseline"
(
  cd "$baseline" &&
  bun install --frozen-lockfile &&
  STWO_THREADS=1 bun run build:kernels &&
  bun run build:browser
)
STWO_THREADS=1 bun run build:kernels
bun run build:browser
bun run build:public
export BEFORE="$baseline/kernels/target" CASE=all_opcode_components
LANES=1 GPU=0 PAIRS=2 bun run bench:cairo:compare > simd-one.json
LANES=8 GPU=0 bun run bench:cairo:compare > simd-eight.json
LANES=8 GPU=1 bun run bench:cairo:compare > webgpu-eight.json
CASE=poseidon LANES=8 GPU=1 bun run bench:cairo:compare > poseidon.json
for fixture in mul_mod bitwise-iterations-4096; do
  CASE=$fixture LANES=8 GPU=1 PAIRS=2 RUNS=2 bun run bench:cairo:compare > "$fixture.json"
done
```

The harness alternates launch order between pairs. By default it runs
four pairs. Each build gets a fresh browser per pair, with one cold proof
followed by two warm proofs.
Set `PAIRS` and `RUNS` to change the sample counts. The harness records
per-proof durations, median stages and artifact hashes. It rejects mismatched
proofs or browsers and requires a hardware adapter for `GPU=1`. Every run
checks execution. The seven pinned cases also check the Rust proof digest.

### Decisions informed by Stwo-zig

- The [packed Cairo evaluator](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/frontends/cairo/proving/air/simd_evaluator.zig)
  informed a shared instruction stream for the scalar and packed evaluators.
  The WASM interpreter works on up to 64 rows per lane, which bounds the
  register file independently of trace height. Verification still evaluates
  the constraints at the sampled point.
- The [fused FFT stages](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/engine/prover/poly/circle/fft_radix8.zig)
  motivated combining three short strides in SIMD registers. For longer
  strides each worker owns disjoint offsets across all participating blocks.
- [Metal sessions](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_metal/README.md)
  keep public resources across requests. Here one worker retains the public
  columns and device. The optional 4 MiB level-17 public frontier skips
  construction of the lower tree. Cairo checks its root before proving.
  Each call generates new trace, lookup, transcript and proof state.
- [CUDA quotient work](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_cuda/executor/quotient/research.md)
  informed the per-domain descriptors. One invocation applies every sample
  group to a row in protocol order. The CPU uses the same descriptors.
- [CUDA backend](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_cuda/README.md)
  motivated bounded device workspaces and fewer round trips. Each packed
  FRI fold and its first four BLAKE2s levels share one submission. Large
  folded lines stay on the device and the host receives a frontier. The table scan keeps
  carries on device across three passes. Table AIR combines each pair
  in registers. Equal-height contributions share interpolation.

Inspect deltas of scan, air, quotient, fold, trees, transforms, failures
and readBytes for each proof. A submission count alone says nothing about
speed. Measure hardware WebGPU separately from SwiftShader. Compare
cold with cold and repeat with repeat, with identical proof parameters.

## Dispatch and limits

The synchronous API and the async prover run the same protocol schedule.
The async backend keeps large extended columns on the device. It reuses them
for BLAKE2s commitments, table AIR, sampling, grouped quotients and FRI.
Scan results feed transforms directly. The AIR pass gathers previous rows
on device. Folding continues down to 128 rows when inputs are resident.
A commitment returns a digest per 64 leaves in resident mode, or per eight
leaves in streaming mode. The host constructs the upper tree. After drawing
queries it fetches aligned 128-row blocks to reconstruct missing siblings.
Keep inputs immutable until the proof finishes.

The CPU handles the public data, witness, sparse fractions, shifted AIR,
Poseidon hashing, transcript, final small layers, openings and verification.
Eligible unshifted polynomial constraints run on the GPU. For BLAKE2s
proof of work from 18 to 32 bits the GPU can search ordered batches. It
reports the first matching nonce, which the host checks on the transcript.
Ineligible jobs download their required columns before CPU use.
A device failure with live buffers aborts the proof. Discard that session.

Use `createProver({ lowMemory: true })` to disable retention, cap tree tiles
at 4,096 leaves and process transforms one column at a time. The default
trades more live device memory for fewer transfers. `stats.bufferBytes` counts
pool capacity. `peakResident` is the high-water mark of separately retained
column bytes. Neither measures driver allocations, host RSS or total VRAM.
`readBytes` counts bytes copied to the host. The ten `readByStage` counters
cover trees, transforms, AIR, quotients, folds, scans, CPU fallback, openings
followed by samples and proof of work. `deviceCopies` counts device-side input and save copies.
Use deltas for cumulative counters across proofs.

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

## Hardware WebGPU measurements

### Cairo proofs

[Paired browser measurements](bench/measurements/cairo-metal.json) on an
Apple M5 Max with Chrome 160, using the same local archive, inputs, 18 queries
and 8 final proof-of-work bits. Both revisions ran the 24-bit interaction
search. The browser worker timed each call from program execution through
proof serialization, including the prover's internal checks. The first proof
includes public preparation. Warm proofs reuse the initialized prover and
public index, reading 34,560 bytes of authenticated pages per proof in these
runs. The timer excludes browser startup, WASM initialization, construction
of the 244 MiB local archive, independent execution replay and digest comparison.

Each row compares the same backend and lane count against [PR #71](https://github.com/teddyjfpender/tstwo/pull/71)
at `0ae6e81`. Values are median milliseconds per proof. Lower times are better.

| Fixture | Backend | Lanes | PR cold | Current cold | Speedup | PR warm | Current warm | Speedup |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `all_opcode_components` | SIMD | 1 | 8,401.9 | 5,364.8 | 1.57× | 8,037.4 | 4,993.9 | 1.61× |
| `all_opcode_components` | SIMD | 8 | 2,958.4 | 1,497.0 | 1.98× | 2,615.4 | 1,221.7 | 2.14× |
| `all_opcode_components` | WebGPU + SIMD | 8 | 1,835.5 | 736.1 | 2.49× | 1,441.6 | 427.3 | 3.37× |
| `poseidon` | WebGPU + SIMD | 8 | 3,140.2 | 698.2 | 4.50× | 2,768.7 | 417.4 | 6.63× |
| `mul_mod` | WebGPU + SIMD | 8 | 1,894.1 | 613.1 | 3.09× | 1,447.8 | 388.4 | 3.73× |
| `bitwise-iterations-4096` | WebGPU + SIMD | 8 | 2,473.5 | 787.6 | 3.14× | 2,048.9 | 554.9 | 3.69× |

For the all-opcode proof, switching from one SIMD lane at `0ae6e81` to
eight lanes plus WebGPU made cold proofs 11.41× faster and warm proofs
18.81× faster. That comparison includes the extra parallelism and the GPU.
With eight lanes and WebGPU on both revisions, the warm gain was 3.37×.
On the current build, adding WebGPU to eight SIMD lanes made warm proofs
2.86× faster on this input.

On Poseidon, three stages individually exceeded 10×. The complete proof
improved by 6.63× warm. These are separate stage medians in milliseconds.

| Stage | PR WebGPU | Current WebGPU | Speedup |
|---|---:|---:|---:|
| Witness expansion and execution | 888.7 | 83.4 | 10.66× |
| Lookup generation | 373.7 | 22.7 | 16.49× |
| Composition and commitment | 816.3 | 64.9 | 12.57× |

Reproduce with the [paired build commands](#comparing-two-builds). The
eight-lane all-opcode and Poseidon runs used four alternating pairs and
three calls per process. The one-lane run used `PAIRS=2 RUNS=3`. The final
two rows used `PAIRS=2 RUNS=2`. Every proof passed execution replay.
Both builds produced the same proof lengths and SHA-256 digests. All rows
except the generated 4,096-iteration case also matched a pinned Rust proof.

### Choosing a lane count

A separate [lane sweep](bench/measurements/cairo-metal.json) ran the current
all-opcode prover with hardware WebGPU. Each lane count had four fresh
browser processes and eight warm calls. Eight lanes had the lowest cold
median. Four had the lowest warm median, about 2% ahead of eight. The warm
timings overlap, so test both on the device you plan to use.

| SIMD lanes with WebGPU | Cold median (ms) | Warm median (ms) |
|---:|---:|---:|
| 1 | 829 | 471 |
| 2 | 760 | 447 |
| 4 | 730 | 432 |
| 8 | 708 | 441 |

Run after building the kernels, browser modules and public archive.

```sh
for lanes in 1 2 4 8 8 4 2 1 8 4 2 1 1 2 4 8; do
  PUBLIC_ARCHIVE=kernels/target/public.bin CASE=all_opcode_components \
    LANES=$lanes GPU=1 HARDWARE=1 RUNS=3 node bench/cairo-browser.mjs
done
```

### Fibonacci proofs

The [raw Fibonacci timings](bench/measurements/device-metal.json) come from
an Apple M5 Max with Chrome 160 and a non-fallback Metal adapter. One worker
proved an eight-column trace using each revision's own Wasm. The order
reversed each round. The table reports median milliseconds per proof over
five rounds after two warmups, including packing and readback. Each proof
passed verification and matched the current SIMD proof byte for byte outside
the timed interval.

| Rows | WebGPU at `0ae6e81` | Current WebGPU | Current single-lane SIMD | WebGPU speedup over `0ae6e81` |
|---:|---:|---:|---:|---:|
| 262,144 | 342.0 | 97.2 | 1,122.7 | 3.52× |
| 524,288 | 859.0 | 154.6 | 2,245.3 | 5.56× |

At 524,288 rows, readback fell from 24,721,368 to 7,952,344 bytes per proof.
The 14.52× ratio on that trace compares current single-lane SIMD with current
WebGPU. Different AIRs, adapters and worker counts need separate measurements.

Set `BROWSER_PATH` to a browser with hardware WebGPU access and run the
following commands from a checkout containing `0ae6e81`.

```sh
bun run build:kernels
HARDWARE=1 LOG=18 RUNS=5 bash bench/compare-device.sh 0ae6e81
HARDWARE=1 LOG=19 RUNS=5 bash bench/compare-device.sh 0ae6e81
```

## Cairo readback measurements after #70

The [raw results](bench/measurements/cairo-residency.json) use the
`all_opcode_components` execution in Chromium 137.0.7151.0 with eight lanes.
Every proof passed the execution check and matched the pinned 452,350-byte
Rust proof by length and SHA-256. The baseline uses the merged implementation
with counters at `45b7b54`. Both builds used the same threaded WASM binary.
The timed interval starts after module, kernel and device setup. It includes
cold public preparation on the first call and excludes verification.

| Backend | Cold seconds | Repeat seconds | GPU readback per proof | GPU pool |
|---|---:|---:|---:|---:|
| Merge baseline, SwiftShader | 158.85 | — | 1,087.33 MiB | 350.01 MiB |
| Resident path, SwiftShader | 151.37 | — | 13.67 MiB | 231.25 MiB |
| Parallel WASM SIMD | 50.92 | 28.67 | 0 | 0 |

The new path reads 14,337,424 bytes versus 1,140,150,272 bytes at baseline,
a 98.74% reduction. The largest remaining reads are tree frontiers (6 MiB),
transforms (4.21 MiB), fold frontiers (2 MiB) and opening blocks (1.39 MiB).
No scan or AIR result was mapped back. The pool shrank, but separate resident
columns peaked at 771.38 MiB and the instrumented device copies totalled
2,275.12 MiB. This run does not establish a reduction in total memory.

These are single observations on a shared Linux runner. The baseline overlapped
other tests. No physical GPU was available and these timings cannot establish
a hardware speedup. Use SIMD on this software adapter.

After `STWO_THREADS=1 bun run build:kernels` and `bun run build:browser`, run

```sh
export CASE=all_opcode_components LANES=8
RUNS=2 node bench/cairo-browser.mjs
GPU=1 SOFTWARE=1 RUNS=1 node bench/cairo-browser.mjs
GPU=1 HARDWARE=1 RUNS=5 node bench/cairo-browser.mjs
```

The last command requires a device explicitly reporting a non-fallback adapter.
Set `BROWSER_PATH` to select a Chromium executable. For an older build, set
`BROWSER_BUILD` to its browser output directory. This keeps the shared WASM
and proof checks, and skips the new transfer budget for the baseline.
The full coverage workflow requires all five accelerated stage counters,
no scan or AIR readback and at most 16 MiB of readback per opcode proof.

## Initial measurements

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

## Refactor measurements

[Raw timings](bench/measurements/refactor.json) cover the implementation at
`23de7f0`. The hardware was a shared EPYC 9V74 with Chromium SwiftShader.
The Node 24.24.0 SIMD comparison against `b034c82` alternated 21 measured
proofs per version per fixture after five warmups. Each matched the Rust bytes.
The geometric mean was **1.17×**. Poseidon improved 1.91×. Wide regressed from
12.48 to 13.72 ms and fixed from 3.03 to 3.18 ms.

For the GPU comparison, use a checkout containing `c853400`, build the kernels
and run `SOFTWARE=1 LOG=13 RUNS=10 bash bench/compare-device.sh c853400`.
Remove `SOFTWARE=1` on a physical adapter. The benchmark reverses execution
order on successive iterations in one worker and checks all 53,400 proof bytes
against SIMD outside timing. It includes packing and readback. After two warmups,
default WebGPU won 7/10 comparisons. Median times were 1,328.55 ms before,
1,033.60 ms after (1.29×) and 189.15 ms for SIMD.

Separate Chromium runs on the same 8,192-row, eight-column fixture gave the
following medians after two warmups and seven measured samples per variant.
Baseline pool and transfer counters were added locally to the old dispatch path.
Use `LOW_MEMORY=1` with `bun run bench:device` or `bun run test:browser` to
select tiled mode. The change in timing direction between paired and separate
runs makes speed conclusions tentative. The memory counts were stable.

| Mode | GPU ms | SIMD ms | Pooled bytes | Bytes read per proof |
|---|---:|---:|---:|---:|
| Previous PR | 1,084.0 | 127.6 | 9,968,128 | 10,747,904 |
| Default | 1,408.2 | 279.8 | 7,084,544 | 2,883,584 |
| Low memory | 1,694.1 | 136.8 | 793,088 | 2,883,584 |

## Scope and compatibility

Run `node bench/core-metrics.mjs 61c5766` and `node bench/core-metrics.mjs`.
Physical lines include comments and blanks. Decisions count conditional expressions,
if statements, cases, loops, catch clauses and short circuits in the TypeScript
syntax tree. The baseline is the merge of #70 into #69.

| Core scope | Lines at merge | Lines now | Decisions at merge | Decisions now |
|---|---:|---:|---:|---:|
| src | 11,486 | 8,722 | 1,312 | 1,212 |
| test | 9,020 | 6,617 | 168 | 140 |

`node bench/size.mjs` counts 8,723 lines including the core entry point,
2,663 standalone Cairo lines and 256 AssemblyScript lines. The total fell
from 14,406 to 11,642. With SIMD the compact STARK graph is 6,644 lines.
Adding browser Cairo and its separate lane worker brings this to 8,857.
This excludes generated data, tools and tests. The 8,000-line target for
the whole implementation remains open.

This branch breaks compatibility. Replace framework and polynomial wrappers
with typed `Air` evaluators and `Uint32Array` columns. The separate generic
backends are gone. The field, Fibonacci and GKR interfaces remain. See the
[migration example](README.md#migration-on-the-compact-prover-branch).

## Assurance

Run `bun run coverage:all` after `bun install --frozen-lockfile` and
`node_modules/.bin/playwright-core install chromium`. The weekly and manual
Prover measurements workflow runs the same gate on Linux. Use Node 24, Bun,
and a disk-backed working directory with at least 12 GiB free. Run the full
suite on its own. The canonical Cairo proof maps several GiB of tables.

The gate inventories tracked and untracked runtime TypeScript before loading
any modules. It respects Git's ignore rules for untracked files.
It counts the core entry point and source tree, the app entry point and
Cairo runtime including the native bridge, both CLIs and worker code.
Istanbul counts executable lines and functions in the TypeScript source.
The denominator excludes tests, benchmarks, fixture generators, build
tooling, AssemblyScript, WGSL and Rust. Browser and SIMD differential tests
exercise those backends through their TypeScript interfaces.

The runner combines the following checks.

- Bun tests and a second run with SIMD enabled for the packed and Stark suites.
- Chromium WebGPU parity in normal and low-memory mode. SwiftShader is the
  default. Use `SOFTWARE=0` on a machine with a compatible hardware adapter.
- Memory-limited worker failure propagation, CLI validation, Node bitwise
  proofs with full preprocessing and with the archive, Chromium bitwise
  and all-opcode proofs, and the disk-backed canonical Pedersen proof.
  The native bridge test replays a fixture through a separate process.
  Run `bun run parity` and `bun run parity:fast` separately for live Rust checks.

The report merges snapshots into `coverage/merged.json`, rejects inconsistent
source locations, lists missed lines and functions, and fails below 100%
on either measure. Branch coverage is reported separately. Rerun
`node bench/assurance/report.mjs --strict` to check a completed run.
The shorter PR checks still publish independent Bun LCOV files for the
default and SIMD runs. Their counters use different instrumentation.
Do not compare instrumented proof times with performance measurements.

`bun run lint` checks promises, exhaustive switches, type imports, redundant
assertions and unsafe coercions across the typed workspaces. Core source
also rejects unsafe calls, returns, arguments, assignments and member access.
The field fixture runner checks all 817 cases, including exact u64 products
from the JSON token text. Replay the query state machine and independent
BLAKE2s tree model with
`SEED=731 RUNS=512 bun test --timeout 60000 packages/core/test/model.test.ts`.
The default is 32 trials per model.

Run `node bench/assurance/rebuild.mjs` to compare two builds of the four
browser entries and both WASM modules, check the WASM imports and enforce
the empty runtime dependency set in core. Then run
`bun bench/assurance/mutations.mjs` to check 15 targeted scheduler changes.
This is a bounded mutation suite for the worker lifecycle only.

`lean assurance/Arithmetic.lean` checks the nearest-even integer model for
M31 multiplication, limb reduction, encoding and the opening-block bound.
It does not prove source-level refinement or the full protocol. The Quint
model samples worker completion and failure orderings. Reproduce with
`npx --yes @informalsystems/quint@0.35.1 run assurance/Pool.qnt --backend=typescript --invariant=safe --max-samples=1000 --max-steps=30 --seed=69`.

## Cairo memory

The public tree has 2²⁵ leaves. Workers now reduce bounded batches into level
20 and retain only levels 0 through 20. Missing siblings below level 20 are
reconstructed from immutable extended columns when the proof opens a path.
The retained public digests occupy about 64 MiB.

The mapped CLI also bounds dense BLAKE2s trace and FRI trees. For a height-25
tree, retaining levels 0 through 18 takes just under 16 MiB of digests.
A full height-25 tree takes just under 2 GiB. These sizes exclude working buffers
and the columns themselves. The CLI allocates packed quotient and fold columns
with at least 2²⁰ rows in disk-backed files and removes them after the proof.
The seeded model compares roots against an independent hash implementation
and openings against dense trees across different partitions and query sets.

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
