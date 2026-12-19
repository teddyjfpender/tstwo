#!/usr/bin/env bash
# Maintainer-only. Requires the pinned checkout prepared by cairo:setup.
set -euo pipefail
cd "$(dirname "$0")/../../.."
dir=packages/cairo/generate
ref=$(realpath "${CAIRO_REF:-packages/cairo/native/target/cairo-ref/stwo_cairo_prover}")
test "$(git -C "$ref" rev-parse HEAD)" = 921797c40598babfcf1b7270e6cb559fd3f935da
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
python "$dir/schedule.py" "$ref"
cp "$dir/base.rs" "$ref/crates/dev_utils/src/bin/tstwo_base.rs"
(cd "$ref" && cargo build --locked --release --bin tstwo_schedule --bin tstwo_base)
bin="$ref/target/release"
"$bin/tstwo_schedule" > "$tmp/air"
python "$dir/witness.py" "$ref" > "$tmp/rows"
python "$dir/keys.py" "$ref" > "$tmp/keys"
bun "$dir/pack.ts" "$tmp/air" "$tmp/rows"
cp "$tmp/keys" packages/cairo/protocol/keys.json
for program in "$ref"/test_data/test_prove_verify_*/compiled.json; do
  name=$(basename "$(dirname "$program")")
  name=${name#test_prove_verify_}
  out="$tmp/${name%_builtin}"
  "$bin/tstwo_cairo" vm "$program" "$out.vm" unused
  "$bin/tstwo_cairo" adapt "$program" "$out.adapt" unused
  "$bin/tstwo_base" "$out.adapt"
done
bun "$dir/vectors.ts" "$ref" "$tmp"
