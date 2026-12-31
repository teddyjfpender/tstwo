#!/usr/bin/env bash
set -euo pipefail
STWO_THREADS=1 bun run cairo:build
bun run build:browser
node bench/assurance/prepare.mjs
COVERAGE_FILE=coverage/runs/default.json bun test --coverage-dir coverage/instrumented --timeout 120000 --preload ./bench/assurance/preload.mjs
COVERAGE_FILE=coverage/runs/simd.json bun test --coverage-dir coverage/instrumented --timeout 120000 \
  --preload ./bench/assurance/preload.mjs --preload ./kernels/enable.ts test-equivalence/stark packages/cairo/packed.test.ts
for mode in 0 1; do
  SOFTWARE=${SOFTWARE:-1} LOW_MEMORY=$mode COVERAGE_FILE=coverage/runs/browser-$mode.json node bench/browser.mjs
done
node_modules/.bin/asc kernels/target/assembly.ts --enable simd --runtime stub --maximumMemory 2 --noAssert -o coverage/small.wasm
COVERAGE_JOB=limits node coverage/failures.mjs
if COVERAGE_JOB=usage node packages/cairo/target/coverage.mjs 2>coverage/usage.log; then exit 1; fi
grep -q 'Expected params.json' coverage/usage.log
COVERAGE_JOB=node bun run cairo:golden
bun run build:public
PUBLIC_ARCHIVE=kernels/target/public.bin COVERAGE_FILE=coverage/runs/cairo-browser.json node bench/cairo-browser.mjs
CASE=all_opcode_components SOFTWARE=1 LANES=4 GPU=1 RUNS=1 COVERAGE_FILE=coverage/runs/cairo-gpu.json node bench/cairo-browser.mjs
COVERAGE_JOB=mapped CAIRO_WORKERS=2 bun run cairo:golden pedersen
node bench/assurance/report.mjs --strict
