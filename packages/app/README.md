# Cairo benchmark lab

The [live lab](https://tstwo-benchmarks.vercel.app) opens on **Scaling**.
Pick a workload, input range and backends, then select **Run sweep**. Every
timing comes from this browser tab. The chart starts empty. Each input runs
on all selected backends before moving to the next size, and every verified
run appears immediately in the chart and history.

- **Scaling** plots one point per input and backend. The default is the full
  range and two runs per backend. **First 3 sizes** selects a shorter range.
  Set both endpoints to one value for a single input. The mobile settings
  button opens the same controls.
- **Programs** compares backends on one of seven standard Cairo programs.
  Choose **Full suite** to run all seven.

Hover, tap or focus a point to compare backends. Select a point or history row
to inspect the actual run. The input axis uses log₂ spacing. **Log Y** separates
widely different values and falls back to linear spacing if a value is zero.

Copy the URL to share settings, such as a
[three-size SHA-256 sweep](https://tstwo-benchmarks.vercel.app/?sweep=sha2&max=1024&metric=throughput&log=1).
Switching between functions or ranges preserves the last run for each in memory.
**Export JSON** saves completed runs, settings and errors, even during a sweep.
Export before reloading or rerunning the same range.

## Choose a scaling workload

The first nine sweeps are browser variants of the
[zkSecurity benchmarks](https://github.com/zksecurity/zkvm-benchmarks/tree/f27856ec17fbd9e85ec31cba9c2cb9e96d8dd08f/stwo).
They use the same 88 input sizes as the
[workload definitions](https://github.com/zksecurity/stwo-book/blob/c2db2af18d87abb3f944a53d8c06e7b0f169c67f/src/benchmarks/index.md).
The last three isolate different costs in the same Cairo Bitwise program.

| Workload | Browser range | What the program does |
| --- | --- | --- |
| [Fibonacci](https://tstwo-benchmarks.vercel.app/?sweep=fib) | 32,768–4,194,304 iterations | Compute F(n) in the Cairo field, starting with 0 and 1. |
| [SHA-256](https://tstwo-benchmarks.vercel.app/?sweep=sha2) | 256–524,288 bytes | Hash a message filled with byte `0x50`. |
| [SHA-256 chain](https://tstwo-benchmarks.vercel.app/?sweep=sha2-chain) | 8–32,768 hashes | Hash a 32-byte seed, then the previous digest. |
| [Keccak-256](https://tstwo-benchmarks.vercel.app/?sweep=sha3) | 256–524,288 bytes | Hash little-endian 64-bit words equal to 1. The book calls this SHA3. |
| [Keccak-256 chain](https://tstwo-benchmarks.vercel.app/?sweep=sha3-chain) | 8–32,768 hashes | Hash the **same** 32-byte seed each time, matching the book's Stwo program. |
| [BLAKE2s-256](https://tstwo-benchmarks.vercel.app/?sweep=blake) | 2,048–262,144 bytes | Hash a message using Cairo's BLAKE compression opcode. |
| [BLAKE2s-256 chain](https://tstwo-benchmarks.vercel.app/?sweep=blake-chain) | 128–16,384 hashes | Hash a 32-byte seed, then the previous digest. |
| [Matrix multiplication](https://tstwo-benchmarks.vercel.app/?sweep=mat-mul) | 4 × 4 to 128 × 128 | Multiply two n × n matrices filled with ones and twos. |
| [secp256k1 doubling](https://tstwo-benchmarks.vercel.app/?sweep=ec) | 256–32,768 doublings | Repeatedly double the generator. The book calls this elliptic curve addition. |
| [Executed code](https://tstwo-benchmarks.vercel.app/?sweep=linear) | 64–32,768 words | Execute extra instructions before returning. |
| [Padded program](https://tstwo-benchmarks.vercel.app/?sweep=words&metric=bytes) | 64–32,768 words | Add unused public words while execution stays at 673 steps. |
| [Bitwise loop](https://tstwo-benchmarks.vercel.app/?sweep=iterations&metric=steps) | 1–512 iterations | Add 13 steps per iteration in a fixed 52-word program. |

## Read the measurements

Each input and backend gets a fresh [worker](worker.ts). **Cold** is the
first proof and includes public table preparation. **Warm** takes the median
of later runs per metric. Inspecting a median opens the nearest real run.
**Latest** follows new results.

### Large inputs

Some inputs exceed the memory of a single Cairo VM instance. The
[execution limits](part-count.ts) divide those runs into parts. Each part
executes in a fresh C VM and produces a separate proof. The browser checks
the proof and independently replays Cairo before passing the public output
to the next program. Message hashing carries the compression state and
applies padding at the end. Matrix multiplication partitions the output rows.

The progress bar counts stages across every scheduled proof. A result
appears only after the entire input has verified. The time, VM steps,
transferred bytes and serialized proof sizes are totals for that run.
For example, 4,194,304 Fibonacci iterations use 32 proofs. The largest
Keccak chain uses 4,096 proofs. Long sweeps can take hours. **Stop** cancels
the active worker and retains completed runs.

A single proof retains its SHA-256 digest. For multiple proofs the
[run digest](proof-parts.ts) is SHA-256 over their ordered, concatenated
32-byte digests. The browser does not produce an aggregated proof.
Program structure, segmentation and proof settings affect cost. Compare
backends at the same input size and phase.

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

The lab uses 18 queries and 8 final proof-of-work bits for interoperability
testing. Historical device measurements live under
[bench/measurements/browser](../../bench/measurements/browser) for regression
tests. The site ships no recorded measurements.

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

## Run the browser worker from the command line

Keep the preview running. In another terminal, use Node 24 with a
hardware-enabled Chromium executable. The [runner](../../bench/site-reference.mjs)
executes real proofs in the deployed worker and checks the proof digests.

```sh
unset CASE SWEEP SIZES BACKENDS
export BROWSER_PATH="/path/to/chrome" SITE_URL=http://127.0.0.1:4173 LANES=8
SWEEP=fib SIZES=32768,65536,131072 RUNS=2 node bench/site-reference.mjs > local-results.json
SWEEP=sha2 SIZES=256,512 BACKENDS=simd,parallel RUNS=1 node bench/site-reference.mjs
```

`BACKENDS` accepts `simd`, `parallel` and `webgpu`. Each selected sweep must
contain at least one selected size. Omit `SWEEP`, `SIZES` and `BACKENDS` to run
the seven standard programs.

## Deploy on Vercel

Use the repository root as the Vercel project root. [vercel.json](../../vercel.json)
builds `packages/app/dist` with the same isolation headers as [Vite](vite.config.ts).
Deploy a preview with `vercel deploy`, check that `crossOriginIsolated` is true
and run a proof. Use `vercel deploy --prod` from the same linked project to publish.
