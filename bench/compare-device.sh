#!/usr/bin/env bash
set -euo pipefail
base=$(git rev-parse --verify "${1:?pass a revision with createProver}^{commit}")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$base" packages/core/src kernels | tar -x -C "$tmp"
ln -s "$PWD/node_modules" "$tmp/node_modules"
# A baseline must use its own Wasm ABI and SIMD implementation.
(cd "$tmp" && bun kernels/build.ts)
cat > "$tmp/worker.ts" <<TS
import * as baseline from './packages/core/src/compact';
import '$PWD/bench/device';
Object.assign(globalThis, { baseline });
TS
bun build "$tmp/worker.ts" --target browser --outfile kernels/target/device.js >&2
BASELINE_WASM="$tmp/kernels/target/stwo.wasm" node bench/device.mjs
