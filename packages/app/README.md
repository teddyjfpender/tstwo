# Cairo benchmark lab

The [live lab](https://tstwo-benchmarks.vercel.app) opens on **Scaling**
with recorded Fibonacci results. Choose a workload and select **Run sweep**
to compare WASM SIMD, parallel SIMD and hardware WebGPU on your device.
The default is two proofs per input and backend. The progress bar tracks
proving stages. Each verified result appears immediately in the chart and history.

- **Programs** compares backends on one of seven standard Cairo programs.
  Choose **Full suite** to run all seven.
- **Scaling** plots browser measurements across input sizes. Hover, tap or
  focus a point to compare backends. Select a point or history row to inspect
  a proof. The input axis uses log₂ spacing. **Log Y** separates widely
  different values and falls back to a linear axis if a value is zero.
- **[Stwo book](https://tstwo-benchmarks.vercel.app/?sweep=fib&source=book)**
  explores the published CPU results at their full input sizes. Compare
  Stwo with two other systems available for the selected workload. An
  asterisk in a compact legend denotes a precompile or builtin.

For proving time, verification time and proof size, select the **Stwo book
CPU** value under a browser chart to open the published result at the
same input size. For example, [Fibonacci at 32,768 iterations](https://tstwo-benchmarks.vercel.app/?sweep=fib&source=book&size=32768)
opens with that row highlighted. The shortcut appears only where the
browser and the report share an input. Hardware and proof settings differ.

Copy the URL to share a reference view, such as
[SHA-256 throughput](https://tstwo-benchmarks.vercel.app/?sweep=sha2&metric=throughput&log=1).
Local samples stay in your browser. **Export JSON** saves individual results,
settings and failures, even during a run. Export before starting another run.

## Choose a scaling workload

The first nine sweeps are browser variants of the
[zkSecurity benchmarks](https://github.com/zksecurity/zkvm-benchmarks/tree/f27856ec17fbd9e85ec31cba9c2cb9e96d8dd08f/stwo).
The last three isolate different costs in the same Cairo Bitwise program.

| Workload | Browser range | What the program does |
| --- | --- | --- |
| [Fibonacci](https://tstwo-benchmarks.vercel.app/?sweep=fib) | 2,048–65,536 iterations | Compute F(n) in the Cairo field, starting with 0 and 1. |
| [SHA-256](https://tstwo-benchmarks.vercel.app/?sweep=sha2) | 32–512 bytes | Hash a message filled with byte `0x50`. |
| [SHA-256 chain](https://tstwo-benchmarks.vercel.app/?sweep=sha2-chain) | 1–8 hashes | Hash a 32-byte seed, then the previous digest. |
| [Keccak-256](https://tstwo-benchmarks.vercel.app/?sweep=sha3) | 32–512 bytes | Hash little-endian 64-bit words equal to 1. The book calls this SHA3. |
| [Keccak-256 chain](https://tstwo-benchmarks.vercel.app/?sweep=sha3-chain) | 1–8 hashes | Hash the **same** 32-byte seed each time, matching the book's Stwo program. |
| [BLAKE2s-256](https://tstwo-benchmarks.vercel.app/?sweep=blake) | 256–4,096 bytes | Hash a message using Cairo's BLAKE compression opcode. |
| [BLAKE2s-256 chain](https://tstwo-benchmarks.vercel.app/?sweep=blake-chain) | 8–128 hashes | Hash a 32-byte seed, then the previous digest. |
| [Matrix multiplication](https://tstwo-benchmarks.vercel.app/?sweep=mat-mul) | 2–32 rows | Multiply two n × n matrices filled with ones and twos. |
| [secp256k1 doubling](https://tstwo-benchmarks.vercel.app/?sweep=ec) | 16–256 doublings | Repeatedly double the generator. The book calls this elliptic curve addition. |
| [Executed code](https://tstwo-benchmarks.vercel.app/?sweep=linear) | 64–32,768 words | Execute extra instructions before returning. |
| [Padded program](https://tstwo-benchmarks.vercel.app/?sweep=words&metric=bytes) | 64–32,768 words | Add unused public words while execution stays at 673 steps. |
| [Bitwise loop](https://tstwo-benchmarks.vercel.app/?sweep=iterations&metric=steps) | 1–512 iterations | Add 13 steps per iteration in a fixed 52-word program. |

## Read the measurements

Each input and backend gets a fresh [worker](worker.ts). **Cold** is the
first proof and includes public table preparation. **Warm** takes the median
of later runs per metric. Inspecting a median opens the nearest real run.
**Latest** follows new results.

The browser references were recorded in Chrome 160 on an Apple M5 Max.
The nine book workloads have one cold and one warm sample per input and
backend. The other references have two warm samples. Increase the run count
to assess variation.

| Browser metric | Measurement |
| --- | --- |
| VM time (ms) | Instantiate the C VM in WebAssembly and execute Cairo. |
| Proving time (ms) | Prove the VM output, including internal checks and serialization. |
| Steps proved / s | Divide VM steps by proving seconds per run, then take the median for Warm. |
| Verify time (ms) | Replay Cairo in TypeScript and verify the proof. |
| Proof size (bytes) | Count the serialized bincode proof bytes. |
| VM steps | Count entries in the execution trace. |

Timers exclude downloads, worker and kernel setup, adapter selection, program
generation and proof digest checks. This also excludes preparing hints such
as the [elliptic curve](book-ec.ts) slopes and reduction constants embedded
in the generated program. Cairo checks the arithmetic during execution.
The seven standard proofs must match their [Rust digests](../cairo/vectors/proofs.json).
Generated inputs use the first verified proof as the length and SHA-256
baseline for all repetitions and backends for that input.

The [Stwo book report](https://github.com/zksecurity/stwo-book/blob/c2db2af18d87abb3f944a53d8c06e7b0f169c67f/src/benchmarks/index.md)
ran on a 48-thread AMD EPYC Rome CPU in July 2025. Its five metrics are
proving time, verification time, proof size, cycle count and peak memory.
The chart converts proving seconds to milliseconds and decimal KB to bytes.
Verification uses milliseconds. Peak memory is in GiB. Exports retain the
published units. Errors, out-of-memory runs and missing values remain distinct.

Use the book to compare trends. Its cycles and the browser's VM steps count
different work. Hardware, programs, precompiles and proof settings differ.
The lab uses 18 queries and 8 final proof-of-work bits for interoperability
testing. It makes no claim of byte-for-byte or security equivalence with the
published systems.

## Run locally

Use a desktop browser with WebAssembly SIMD and several GiB of free memory.
Keep the tab active. Parallel SIMD needs cross-origin isolation and shared
memory. The lane count includes the coordinator. WebGPU requires a hardware
adapter and also uses SIMD for CPU work.

From the repository root, run `bun install --frozen-lockfile` and `bun run dev`.
Open the URL printed by Vite. To preview the production build, run

```sh
bun run build:site
./node_modules/.bin/vite preview packages/app --host 127.0.0.1 --port 4173 --strictPort
```

Restart the dev server or rebuild after changing the VM, kernels, prover or
worker. The [asset builder](../../bench/build-site.ts) prepares the public
Merkle frontier and both [C VM builds](vendor/cairo-vm-c/README.md).
`node bench/site-ui.mjs` checks the UI with simulated worker replies.

## Refresh the datasets

Keep the preview running. In another terminal, use Node 24 and a
hardware-enabled Chromium executable. The [reference runner](../../bench/site-reference.mjs)
runs real proofs. This command writes the nine workloads to
`book-reference.json`, preserving `reference.json` and `scaling-reference.json`.

```sh
unset CASE SWEEP SIZES BACKENDS
export BROWSER_PATH="/path/to/chrome" SITE_URL=http://127.0.0.1:4173 LANES=8
out=$(mktemp)
SWEEP=fib,mat-mul,sha2,sha3,blake,sha2-chain,sha3-chain,blake-chain,ec RUNS=2 \
  node bench/site-reference.mjs > "$out" &&
  mv "$out" packages/app/book-reference.json
```

For a quick standalone check, filter a sweep by size and backend. Keep
partial results separate from the reference files.

```sh
SWEEP=sha2 SIZES=32,256 BACKENDS=simd,parallel RUNS=2 node bench/site-reference.mjs
```

`BACKENDS` accepts `simd`, `parallel` and `webgpu`. Each selected sweep must
contain at least one selected size. With `RUNS=3`, omit `SWEEP` for the seven
standard programs or use `SWEEP=linear,words,iterations` for the Bitwise data.

To rebuild the historical tables, use a local Stwo book checkout at
`c2db2af18d87abb3f944a53d8c06e7b0f169c67f`. The
[importer](../../bench/import-stwo-book.mjs) checks the Markdown digest first.

```sh
out=$(mktemp)
node bench/import-stwo-book.mjs /path/to/stwo-book/src/benchmarks/index.md > "$out" &&
  mv "$out" packages/app/book-data.json &&
  bun test packages/app/reference.test.ts packages/app/book-*.test.ts &&
  bun run build:site
```

## Deploy on Vercel

Use the repository root as the Vercel project root. [vercel.json](../../vercel.json)
builds `packages/app/dist` with the same isolation headers as [Vite](vite.config.ts).
Deploy a preview with `vercel deploy`, check that `crossOriginIsolated` is true
and run a proof. Use `vercel deploy --prod` from the same linked project to publish.
