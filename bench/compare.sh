#!/usr/bin/env bash
set -euo pipefail
base=$(git rev-parse --verify "${1:-origin/main}^{commit}")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Build only the source graph, excluding historical test-generator artifacts.
git archive "$base" packages/core/src packages/core/index.ts test-equivalence/stark/cases.ts | tar -x -C "$tmp"
ln -s "$PWD/node_modules" "$tmp/node_modules"
for dir in "$tmp" "$PWD"; do
  printf "export { prove, verifyOrThrow, enableProverKernels } from '%s/packages/core/index';\nexport { cases } from '%s/test-equivalence/stark/cases';\n" "$dir" "$dir" > "$tmp/entry.ts"
  name=base
  if [[ "$dir" == "$PWD" ]]; then name=head; fi
  bun build "$tmp/entry.ts" --target node --outfile "$tmp/$name.mjs" >&2
done
node bench/compare.mjs "$tmp/base.mjs" "$tmp/head.mjs"
