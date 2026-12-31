#!/usr/bin/env bash
set -euo pipefail
base=$(git rev-parse --verify "${1:?pass a revision with createProver}^{commit}")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$base" packages/core/src | tar -x -C "$tmp"
ln -s "$PWD/node_modules" "$tmp/node_modules"
cat > "$tmp/worker.ts" <<TS
import * as baseline from './packages/core/src/compact';
import '$PWD/bench/device';
Object.assign(globalThis, { baseline });
TS
bun build "$tmp/worker.ts" --target browser --outfile kernels/target/device.js
node bench/device.mjs
