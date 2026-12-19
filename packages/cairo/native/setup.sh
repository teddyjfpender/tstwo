#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
cd "$root"
git submodule update --init rust-reference/stwo
test "$(git -C rust-reference/stwo rev-parse HEAD)" = 7452572803436df0674ab2c7c619568949757591
mkdir -p "$here/target"
cd "$here/target"
checkout_pin() {
  local name=$1 url=$2 commit=$3
  if [[ ! -e "$name/.git" ]]; then
    git init -q "$name"
  fi
  if ! git -C "$name" cat-file -e "$commit^{commit}" 2>/dev/null; then
    git -C "$name" fetch --depth=1 "$url" "$commit"
  fi
  git -C "$name" checkout --quiet --detach "$commit"
  test "$(git -C "$name" rev-parse HEAD)" = "$commit"
}
checkout_pin cairo-vm-ref https://github.com/lambdaclass/cairo-vm.git b1a91f929b5fa29a1a2e9e6990a68a1220c0c673
checkout_pin cairo-ref https://github.com/starkware-libs/stwo-cairo.git 921797c40598babfcf1b7270e6cb559fd3f935da
if [[ ! -e ref ]]; then ln -s "$root/rust-reference/stwo" ref; fi
test "$(realpath ref)" = "$(realpath "$root/rust-reference/stwo")"
cd cairo-ref
if ! git apply --reverse --check --directory=stwo_cairo_prover "$here/workspace.patch" 2>/dev/null; then
  git apply --directory=stwo_cairo_prover "$here/workspace.patch"
fi
cd stwo_cairo_prover
cp "$here/tstwo_cairo.rs" crates/dev_utils/src/bin/tstwo_cairo.rs
cargo build --locked --release --bin tstwo_cairo
