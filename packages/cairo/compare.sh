#!/usr/bin/env bash
# Compare fresh binaries in both directions, including native deserialization.
set -euo pipefail
cd "$(dirname "$0")/../.."
ref=$(realpath "${CAIRO_REF:-packages/cairo/native/target/cairo-ref/stwo_cairo_prover}")
tmp=$(mktemp -d "${CAIRO_SCRATCH:-$PWD}/.tstwo-bench-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
bin="$ref/target/release/tstwo_cairo"
export RAYON_NUM_THREADS=${RAYON_NUM_THREADS:-4}
export TMPDIR="$tmp"
if [[ $# == 0 ]]; then set -- range_check_bits_128 range_check_bits_96 bitwise add_mod mul_mod poseidon all_opcode_components pedersen all_builtins; fi
for name in "$@"; do
  case "$name" in
    all_opcode_components|all_builtins) dir=$name ;;
    *) dir=${name}_builtin ;;
  esac
  params=packages/cairo/test-params.json
  case "$name" in pedersen|all_builtins) params=packages/cairo/test-params-all.json ;; esac
  compiled="$ref/test_data/test_prove_verify_$dir/compiled.json"
  echo "$name"
  time "$bin" direct "$compiled" "$tmp/ref" "$params"
  if [[ ${CAIRO_MAPPED:-0} == 1 || $params == *-all.json ]]; then
    time bun --smol packages/cairo/standalone.ts "$params" "$compiled" "$tmp/$name.bin"
  else
    time node packages/cairo/target/standalone.mjs "$params" "$compiled" "$tmp/$name.bin"
  fi
  cmp "$tmp/ref.full.bin" "$tmp/$name.bin"
  "$bin" verify-bin "$tmp/$name.bin" "$tmp/verify" "$params"
  echo "PASS $name ($(wc -c < "$tmp/$name.bin") bytes)"
done
