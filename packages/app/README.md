# Cairo benchmark lab

Open the [live lab](https://tstwo-benchmarks.vercel.app) to run a Cairo Zero
program on your device and compare STARK proving times across
WASM SIMD, parallel SIMD and hardware WebGPU. The default is **All opcode
components**, three runs per available backend. Choose **Full suite** to try
all seven programs. A **Reference** chart shows recorded measurements until
you start a local run. Each verified proof updates the chart and run history
immediately. The progress bar tracks worker checkpoints and the current
proof number. Time spent per checkpoint can vary.

## Explore scaling

Choose **Scaling** and select one of three experiments on the same Cairo
Bitwise template. Each link opens recorded results from Chrome 160 on an
Apple M5 Max. Use **Run sweep** to repeat the experiment locally. A sweep
defaults to one cold and one warm proof per size and backend. The reference
measurements use one cold and two warm proofs.

| Experiment | Input sizes | What changes |
| --- | --- | --- |
| [Executed code](https://tstwo-benchmarks.vercel.app/?sweep=linear&metric=throughput) | 64 to 32,768 words | Extra two-word instructions execute before the return. VM steps increase from 679 to 17,031. |
| [Padded program](https://tstwo-benchmarks.vercel.app/?sweep=words&metric=bytes) | 64 to 32,768 words | Unused words follow the return. They enlarge public memory while execution stays at 673 steps. |
| [Bitwise loop](https://tstwo-benchmarks.vercel.app/?sweep=iterations&metric=steps) | 1 to 512 iterations | The 52-word program changes its loop count. Each iteration adds 13 steps. |

The input axis uses a base-2 logarithmic scale. **Log Y** helps compare
backends with very different speeds. Hover, tap or use the keyboard to
compare measurements at one size. Select a point or a history row for proof
details. If a median falls between two samples, the chart opens the nearest
measured run. Copy the URL to share the experiment, metric, phase and scale
with the reference data. Export JSON to save the local run.

The curves draw on the approach in the
[Stwo book benchmarks](https://github.com/zksecurity/stwo-book/tree/c2db2af18d87abb3f944a53d8c06e7b0f169c67f/src/benchmarks).
All points come from this lab. Latency can vary across inputs even when
their trace lengths are similar. Check VM steps and proof size alongside
timings, and repeat a sweep before drawing conclusions about small changes.

Use a desktop browser with WebAssembly SIMD and several GiB of free memory.
Keep the tab active and close other heavy workloads. Parallel SIMD requires
cross-origin isolation and shared memory. It defaults to the largest of 2, 4
or 8 lanes supported by the reported logical processor count, including the
coordinator. WebGPU uses the selected SIMD lanes for CPU work and requires a
hardware adapter. The single-lane baseline always uses one lane.

## Run locally

Run these commands from the repository root with Bun installed.

```sh
bun install --frozen-lockfile
bun run dev
```

Open the localhost URL printed by Vite. To preview the production build, use

```sh
bun run build:site
./node_modules/.bin/vite preview packages/app --host 127.0.0.1 --port 4173 --strictPort
```

The dev and build scripts prepare the worker assets. After editing
the VM, prover, kernels or worker, restart the dev server or rebuild the site.
The [asset builder](../../bench/build-site.ts) checks the 4 MiB public Merkle
frontier and bundles the [pinned C VM](vendor/cairo-vm-c/README.md). A clean
build computes the frontier locally. The site serves no full public archive.

After the build, run `node bench/site-ui.mjs` with Chromium installed through
Playwright or set `BROWSER_PATH`. This checks the controls and error handling
using simulated worker replies. The reference runner below runs real proofs.

## Interpret a result

The [app](lab.ts) schedules one program and backend at a time. In a sweep
it fills a curve at a time, starting with WebGPU when selected. Each input
and backend pair gets a fresh [worker](worker.ts). The first call is **Cold**
and includes public table preparation. **Warm** shows the
[median](measurements.ts) of subsequent calls in that worker, computed
separately for each metric. **Latest** updates as each proof completes.
Use Cold or Warm to compare the same phase across backends.

| Metric | Timed work |
| --- | --- |
| VM | Instantiate the C VM in WebAssembly and execute the program |
| Prove | Prove the VM output with TStwo, including internal checks and serialization |
| Steps proved / s | Divide VM steps by proving seconds for each run before computing medians |
| Verify | Replay the original program in TypeScript and verify the proof |
| Proof size | Count bytes in the serialized bincode proof |
| VM steps | Count entries in the VM execution trace |

Asset downloads, worker startup, kernel initialization, adapter selection and
digest checks are outside these timers. For the seven standard programs each
proof must match the byte length and SHA-256 of its
[Rust reference](../cairo/vectors/proofs.json). Generated sizes have no
pinned Rust digest. Each undergoes independent TypeScript replay and proof
verification. Subsequent runs across all selected backends must match the
first verified length and digest for that exact input. The settings
of 18 queries and 8 final proof-of-work bits are for interoperability testing.
The [paged archive benchmarks](../../BROWSER.md#cold-proofs-with-a-local-public-archive)
use different preprocessing and timing boundaries.

The app downloads static assets and keeps proofs and results in your browser.
**Export JSON** saves individual samples and failures, including browser,
device and sweep information. You can export a partial run while it is in
progress or after stopping. Starting another run replaces the previous one.

## Refresh the reference chart

With the production preview running, use Node 24 and a hardware-enabled Chromium
executable. The [reference runner](../../bench/site-reference.mjs) checks all
three backends and the applicable digest for each input before writing the
measurements.

```sh
unset CASE SWEEP
export BROWSER_PATH="/path/to/chrome" SITE_URL=http://127.0.0.1:4173 LANES=8 RUNS=3
out=$(mktemp)
node bench/site-reference.mjs > "$out" && \
  mv "$out" packages/app/reference.json && bun run build:site

out=$(mktemp)
SWEEP=linear,words,iterations node bench/site-reference.mjs > "$out" && \
  mv "$out" packages/app/scaling-reference.json && \
  bun test packages/app/reference.test.ts && bun run build:site
```

Leave `CASE` unset for all seven programs. For a quick check, run with
`CASE=bitwise` and write the output to a separate file.

## Deploy on Vercel

Use the repository root as the Vercel project root. The root
[vercel.json](../../vercel.json) runs `bun run build:site`, publishes
`packages/app/dist` and sets the same isolation headers as
[Vite](vite.config.ts). Deploy a preview with `vercel deploy`, check that
`crossOriginIsolated` is true and run a proof. Use `vercel deploy --prod`
from the same linked project to publish.
