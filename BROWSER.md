# Browser proving

The browser modules run without npm dependencies. The protocol implementation and
local hash and curve code are experimental and unaudited. The fixture parameters
are for interoperability testing only. The public-table curve arithmetic is
variable time. Avoid using it for secret keys.

## Build and run

Run `bun install --frozen-lockfile` and `bun run build:browser`. Serve
`kernels/target/browser` from HTTPS or localhost. Use `core/src/compact.js`
for STARKs, `core/src/verify.js` for verification without GPU shaders,
`core/index.js` for the larger API including GKR, or `cairo/browser.js` for
supported compiled Cairo programs. Each independently built browser module
has its own kernel registry. Enable kernels through the module you prove with.
For optional SIMD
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

Try the [benchmark lab](https://tstwo-benchmarks.vercel.app) on your own
device. The [scaling view](https://tstwo-benchmarks.vercel.app/?sweep=fib)
compares proving time, steps proved per second, VM time, verification time,
proof size and VM steps across input sizes. It includes browser versions of
all nine [Stwo book benchmarks](https://tstwo-benchmarks.vercel.app/?sweep=fib&source=book).
Select the Stwo book CPU value to find the same input in the July 2025 report.
The published runs use different hardware, programs and proof settings.
The [site guide](packages/app/README.md) explains the input ranges, three
additional Bitwise sweeps, seven standard programs, checks and JSON export.

On the [measured Apple silicon machine](#hardware-webgpu-measurements),
hardware WebGPU with four WASM SIMD lanes had the lowest median for
all-opcode proofs in the lane sweep. The lanes handle lookup generation alongside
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
34,560 bytes of page data. The retained public data includes about 30 MiB
of smaller inputs, 89 MiB of their coefficients and extensions, and 8 MiB
of tree digests. Range and XOR tables share identical columns while keeping
their original positions in the commitment. These figures exclude device
buffers and proof scratch space. A failed index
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
The first worker runs bitwise between the two all-opcode calls.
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
unset TRACE SOFTWARE LOW_MEMORY KERNEL_BUILD BROWSER_BUILD COVERAGE_FILE
export BEFORE="$baseline/kernels/target" CASE=all_opcode_components RUNS=3 PAIRS=4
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
per-proof durations, median stages, transfers and artifact hashes. It rejects mismatched
proofs or browsers and requires a hardware adapter for `GPU=1`. Every run
checks execution. The seven pinned cases also check the Rust proof digest.

To exercise different programs in one worker, pass a comma-separated list
to the browser harness. Each round visits the list in order. Only the first
call is cold. The harness measures `GPUQueue.writeBuffer` uploads on every
revision and checks them against the prover counters when available.

```sh
PUBLIC_ARCHIVE=kernels/target/public.bin LANES=8 GPU=1 HARDWARE=1 RUNS=2 \
  CASE=bitwise,all_opcode_components,poseidon node bench/cairo-browser.mjs
```

### Decisions informed by Stwo-zig

- The [packed Cairo evaluator](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/frontends/cairo/proving/air/simd_evaluator.zig)
  informed a shared instruction stream for the scalar and packed evaluators.
  The WASM interpreter works on up to 64 rows per worker tile, which bounds the
  register file independently of trace height. Verification still evaluates
  the constraints at the sampled point.
- The [fused FFT stages](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/engine/prover/poly/circle/fft_radix8.zig)
  motivated combining three short strides in SIMD registers. Radix-four
  stages combine pairs of longer strides on SIMD and WebGPU. Each SIMD
  worker owns disjoint offsets across all participating blocks.
- The [twiddle tower](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/engine/prover/poly/twiddle_tower.zig)
  and [Metal twiddle buffers](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_metal/resident/twiddles.zig)
  informed the FFT cache. Smaller canonical domains borrow the larger
  domain's x-coordinate stages. The worker shares at most 48 MiB of CPU
  twiddles through log size 22. Larger domains belong to one proof.
- [Metal sessions](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_metal/README.md)
  keep public resources across requests. Here one worker retains the public
  columns and device. The optional 4 MiB level-17 public frontier skips
  construction of the lower tree. Cairo checks its root before proving.
  Each call generates new trace, lookup, transcript and proof state.
- [CUDA quotient work](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_cuda/executor/quotient/research.md)
  informed the per-domain descriptors. One invocation applies every sample
  group to a row in protocol order. The CPU uses the same descriptors.
- [CUDA backend](https://github.com/starknet-innovation/stwo-zig/blob/98a1d626598796a51f50ee7f51bde892068d25e7/src/integrations/cairo_cuda/README.md)
  motivated bounded device workspaces and fewer round trips. Each WebGPU
  FRI tile computes a fold, hashes its leaves and builds six parent levels
  in one submission. Large folded lines stay on the device and the host
  receives a frontier. The three scan stages keep carries on device.
  Sparse inputs add an initial scatter. Table AIR combines each pair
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
on device. With SIMD the default dispatch policy folds resident layers on
WebGPU through 16,384 output rows, then downloads the line once for the
remaining CPU folds. Without SIMD, resident folds continue to 128 rows.
A commitment returns a digest per 64 leaves in resident mode, or per eight
leaves in streaming mode. The host constructs the upper tree. After drawing
queries it fetches aligned 64-row blocks to reconstruct missing siblings.
Packed FRI columns use 128-row blocks for paired openings at shorter heights.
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
pool capacity. `peakResident` is the high-water mark of proof-local
column bytes. Two additional caches hold canonical FFT tables
(`twiddleBytes`) and authenticated public extensions (`publicTableBytes`).
Each has a 64 MiB cap. Both are disabled in low-memory mode and released
on close. These counters exclude driver allocations and host memory.
`uploadBytes` counts host writes to the device. `readBytes` counts bytes
copied to the host. The ten `readByStage` counters
cover trees, transforms, AIR, quotients, folds, scans, CPU fallback, openings
followed by samples and proof of work. `deviceCopies` counts bytes copied
between device buffers for inputs, including cached twiddles.
Use deltas for cumulative counters across proofs.

The default threshold is 65,536 leaves or extended words. With SIMD enabled,
transforms below 65,536 rows require sixteen times the usual work to justify
uploading and reading back a batch. This is a heuristic.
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

[Paired browser measurements](bench/measurements/cairo-metal.json) compare
[PR #71](https://github.com/teddyjfpender/tstwo/pull/71) at `0ae6e81`
with `f6bc443` on an Apple M5 Max running Chrome 160. Each row holds the
backend and lane count fixed. The largest warm speedup was **8.58×** on
Poseidon. Values are median milliseconds per proof. Lower times are better.

| Fixture | Backend | Lanes | PR cold | Current cold | Speedup | PR warm | Current warm | Speedup |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `all_opcode_components` | SIMD | 1 | 8,576.2 | 4,553.1 | 1.88× | 8,218.7 | 4,319.9 | 1.90× |
| `all_opcode_components` | SIMD | 8 | 3,866.2 | 1,753.3 | 2.21× | 3,243.2 | 1,488.1 | 2.18× |
| `all_opcode_components` | WebGPU + SIMD | 8 | 3,353.9 | 1,013.4 | 3.31× | 2,651.9 | 612.0 | 4.33× |
| `poseidon` | WebGPU + SIMD | 8 | 3,644.5 | 689.9 | 5.28× | 3,003.4 | 350.2 | 8.58× |
| `mul_mod` | WebGPU + SIMD | 8 | 2,842.3 | 824.5 | 3.45× | 2,332.9 | 512.7 | 4.55× |
| `bitwise-iterations-4096` | WebGPU + SIMD | 8 | 4,481.1 | 706.6 | 6.34× | 3,570.5 | 437.3 | 8.17× |

For all-opcode proofs, moving from one SIMD lane at `0ae6e81` to eight lanes
plus WebGPU at `f6bc443` gave **13.43× warm** and **8.46× cold**. This includes
the gain from switching backends and adding CPU lanes. With WebGPU and
eight lanes on both revisions the warm gain was **4.33×**. Warm GPU
uploads fell from 771.2 to 22.4 MiB per proof and readback from 13.7 to
9.2 MiB. The first proof uploaded 106.5 MiB on the current build.

A second set of pairs compared `f6bc443` with the earlier optimization
commit `d33a2f4`. Other jobs ran on the same machine during both sets.
Load varied enough that the same build's warm all-opcode GPU median was
460.1 ms in this set and 612.0 ms above. Compare within each pair of
builds. The raw samples and artifact hashes are in `priorComparison`.

| Fixture | Backend | Lanes | Warm at `d33a2f4` (ms) | Warm at `f6bc443` (ms) | Speedup |
|---|---|---:|---:|---:|---:|
| `all_opcode_components` | SIMD | 1 | 7,105.4 | 4,697.9 | 1.51× |
| `all_opcode_components` | SIMD | 8 | 2,328.8 | 2,073.1 | 1.12× |
| `all_opcode_components` | WebGPU + SIMD | 8 | 653.0 | 460.1 | 1.42× |
| `poseidon` | WebGPU + SIMD | 8 | 624.2 | 346.9 | 1.80× |

The following warm Poseidon stage medians measure time between worker
progress events. A stage can include waits for earlier GPU work. The
individual medians need not sum to the overall median.

| Stage | PR WebGPU (ms) | Current WebGPU (ms) | Speedup |
|---|---:|---:|---:|
| Execution and witness expansion | 930.6 | 69.9 | 13.32× |
| Lookup generation | 416.2 | 24.6 | 16.89× |
| Composition and commitment | 838.8 | 41.4 | 20.27× |

The timer covers the TypeScript VM, proof generation, internal checks
and serialization. Cold proofs include preparing public data from the
244 MiB local archive. Warm calls reuse the worker and read 34,560 bytes
of authenticated pages each. Browser startup, WASM and GPU initialization,
archive creation, independent replay and digest checks are outside the timer.
The [browser app](packages/app/README.md) times the C VM separately and
loads a 4 MiB frontier, so its timings cover a different workload.

Reproduce with the [paired build commands](#comparing-two-builds). The
eight-lane all-opcode and Poseidon runs used four alternating pairs and
three calls per process. The one-lane run used `PAIRS=2 RUNS=3`. The
`mul_mod` and generated cases used `PAIRS=2 RUNS=2`. For the second set,
substitute `d33a2f4` as the archive revision and use `PAIRS=2 RUNS=2` for
both CPU configurations. Each build used 18 queries, 24 interaction
proof-of-work bits and 8 final proof-of-work bits. Every proof passed
execution replay and matched in length and SHA-256 across builds. All
except the generated 4,096-iteration case also matched a pinned Rust proof.

### Choosing a lane count

A separate [lane sweep](bench/measurements/cairo-metal.json) ran the current
all-opcode prover with hardware WebGPU. Each lane count had four fresh
browser processes and eight warm calls. Four lanes had the lowest cold
and warm medians. Its warm median was within 1% of one lane. The samples
overlap across all four configurations, so test on the target device.

| SIMD lanes with WebGPU | Cold median (ms) | Warm median (ms) |
|---:|---:|---:|
| 1 | 927.2 | 391.1 |
| 2 | 790.4 | 413.5 |
| 4 | 726.9 | 388.0 |
| 8 | 831.8 | 460.3 |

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
proved an eight-column trace using each revision's own WASM. The order
reversed each round. The table reports median milliseconds per proof over
five rounds after two warmups, including packing and readback. Each proof
passed verification and matched the current SIMD proof byte for byte outside
the timed interval.

| Rows | WebGPU at `0ae6e81` | Current WebGPU | Current single-lane SIMD | WebGPU speedup over `0ae6e81` |
|---:|---:|---:|---:|---:|
| 262,144 | 358.3 | 65.8 | 1,009.0 | 5.45× |
| 524,288 | 859.7 | 87.2 | 1,995.7 | 9.86× |

At 524,288 rows, average readback fell from 24,721,368 to 7,989,272 bytes
per proof across all seven calls. On the same trace at `f6bc443`, hardware
WebGPU was 22.89× faster than single-lane SIMD. Different AIRs, adapters
and worker counts need separate measurements.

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

Run `node bench/core-metrics.mjs` on the workspace or append a revision to
measure that commit. The table compares the merge of #70 into #69 at
`61c5766`, PR #71 at `0ae6e81` and the current implementation. Physical
lines include comments and blanks. Decisions count conditional expressions,
if statements, cases, loops, catch clauses and short circuits in the TypeScript
syntax tree. Workspace counts include new source files and respect Git ignores.

| Core scope | Merge lines | PR #71 lines | Current lines | Merge decisions | PR #71 decisions | Current decisions |
|---|---:|---:|---:|---:|---:|---:|
| src | 11,486 | 8,821 | 10,278 | 1,312 | 1,264 | 1,686 |
| test | 9,020 | 6,636 | 8,157 | 168 | 145 | 299 |

`node bench/size.mjs` counts 10,279 core lines including the package entry
point, 3,347 Cairo lines and 940 AssemblyScript lines across the kernel
modules. The 14,566 total excludes generated data, build tools and tests.
The 8,000-line target for the whole implementation remains open.

The same command follows imports for three browser configurations, counting
each TypeScript file once in full before tree shaking. The verifier uses
5,791 lines. The compact prover with SIMD uses 8,843 lines. Including browser
Cairo and the separate lane worker brings the combined total to 11,763 lines.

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
It counts the core entry point and source tree, the CLI example in `packages/app/index.ts` and
Cairo runtime including the native bridge, both CLIs and worker code.
Istanbul counts executable lines and functions in the TypeScript source.
The denominator excludes tests, benchmarks, fixture generators, build
tooling, the benchmark website, AssemblyScript, WGSL and Rust. Browser and SIMD differential tests
exercise those backends through their TypeScript interfaces.

The runner combines the following checks.

- Bun tests and a second run with SIMD enabled for the packed and Stark suites.
- Chromium WebGPU parity in normal and low-memory mode. The STARK smoke
  tests use SwiftShader by default. Use `SOFTWARE=0` to let Chromium choose
  an adapter for those tests. The Cairo all-opcode coverage job always uses
  SwiftShader. Use the [paired benchmark](#comparing-two-builds) for hardware.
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

Run `node bench/assurance/rebuild.mjs` to compare two builds of all five
browser entries and both WASM modules, check the WASM imports and enforce
the empty runtime dependency set in core. This also checks that the verifier
bundle excludes compute shaders and that esbuild can bundle the public
Cairo browser and verifier imports without plugins. Then run
`bun bench/assurance/mutations.mjs` to check 15 targeted scheduler changes.
This is a bounded mutation suite for the worker lifecycle only.

`lean assurance/Arithmetic.lean` checks the nearest-even integer model for
M31 multiplication, limb reduction, encoding and the 128-row opening bound.
It does not prove source-level refinement or the full protocol. The Quint
model samples worker completion and failure orderings. Reproduce with
`npx --yes @informalsystems/quint@0.35.1 run assurance/Pool.qnt --backend=typescript --invariant=safe --max-samples=1000 --max-steps=30 --seed=69`.

## Cairo memory

The public tree has 2²⁵ leaves. Full preprocessing reduces bounded batches
into level 20 and retains only levels 0 through 20. The prover reconstructs
missing siblings below level 20 from immutable extended columns as it opens
each path.
The retained public digests occupy about 64 MiB. The optional
[paged archive](#cold-proofs-with-a-local-public-archive) retains levels
0 through 17, or about 8 MiB of digests.

The mapped CLI also bounds dense BLAKE2s trace and FRI trees. For a height-25
tree, retaining levels 0 through 18 takes just under 16 MiB of digests.
A full height-25 tree takes just under 2 GiB. These sizes exclude working buffers
and the columns themselves. The CLI allocates packed quotient and fold columns
with at least 2²⁰ rows in disk-backed files and removes them after the proof.
The seeded model compares roots against an independent hash implementation
and openings against dense trees across different partitions and query sets.

The historical Node bitwise measurements recorded at `c853400` used one
run per version. RSS at public preparation fell from 2,861 to 924 MiB
and final RSS from 3,700 to 1,761 MiB.
Total elapsed times were 27.14 and 34.06 seconds respectively on a shared
runner. Memory readings were sampled at stage boundaries. Both proofs
matched the pinned 261,798-byte bincode digest. The comparison is too noisy
to infer a latency gain.

The Chromium worker replay from that report produced the same bincode digest
in 57.59 s cold and 14.33 s warm. Both proofs passed execution checks. This is
one pair under shared load. The cold timing includes generating public data
and excludes worker startup, module loading and WASM compilation. Reuse only
applies to repeated proofs on the same public profile.
