#!/usr/bin/env bash
set -euo pipefail
bun run build:kernels
dir=packages/cairo/target
mkdir -p "$dir/protocol"
cp packages/cairo/protocol/components.br "$dir/protocol"
bun build packages/cairo/standalone.ts --target node --outfile "$dir/standalone.mjs"
