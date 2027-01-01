# Cairo benchmark lab

Open the [live lab](https://tstwo-benchmarks.vercel.app) to run a Cairo Zero
program on your device and compare STARK proving times across
WASM SIMD, parallel SIMD and hardware WebGPU. The default is **All opcode
components**, three runs per available backend. Choose **Full suite** to try
all seven programs. A **Reference** chart shows recorded measurements until
you start a local run.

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

The [app](lab.ts) schedules one program and backend at a time. Each pair gets
a fresh [worker](worker.ts). The first call is **Cold** and includes public
table preparation. **Warm** shows the [median](measurements.ts) of subsequent
calls in that worker, computed separately for each metric.

| Metric | Timed work |
| --- | --- |
| VM | Instantiate the C VM in WebAssembly and execute the program |
| Prove | Prove the VM output with TStwo, including internal checks and serialization |
| Verify | Replay the original program in TypeScript and verify the proof |

Asset downloads, worker startup, kernel initialization, adapter selection and
digest checks are outside these timers. Each proof must match the byte length
and SHA-256 of its [Rust reference](../cairo/vectors/proofs.json). The settings
of 18 queries and 8 final proof-of-work bits are for interoperability testing.
The [paged archive benchmarks](../../BROWSER.md#cold-proofs-with-a-local-public-archive)
use different preprocessing and timing boundaries.

The app downloads static assets and keeps proofs and results in your browser.
**Export JSON** saves individual samples and failures, including browser and
device information. Review the file before sharing it.

## Refresh the reference chart

With the production preview running, use Node and a hardware-enabled Chromium
executable. The [reference runner](../../bench/site-reference.mjs) checks all
three backends and the same Rust digests before writing the measurements.

```sh
unset CASE
out=$(mktemp)
BROWSER_PATH="/path/to/chrome" SITE_URL=http://127.0.0.1:4173 LANES=8 RUNS=3 \
  node bench/site-reference.mjs > "$out" && \
  mv "$out" packages/app/reference.json && bun run build:site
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
