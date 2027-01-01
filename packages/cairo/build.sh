#!/usr/bin/env bash
set -euo pipefail
bun run build:kernels
dir=packages/cairo/target
mkdir -p "$dir/protocol"
cp packages/cairo/protocol/components.br "$dir/protocol"
# Resolve workspace sources even before the ESM distribution is built.
bun build packages/cairo/standalone.ts --target node --conditions=bun --outfile "$dir/standalone.mjs"
