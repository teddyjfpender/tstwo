# Cairo VM C for the benchmark worker

The [upstream browser bridge](https://github.com/teddyjfpender/cairo-vm-c/tree/827b055d7d135af3b141d80518c1ae2bb67ddb11/browser)
from [PR #50](https://github.com/teddyjfpender/cairo-vm-c/pull/50) exports Cairo Zero
execution as segmented memory and a terminal trace. The worker passes this
output to the TStwo prover. An independent TypeScript interpreter replays
the original program during verification.

This directory contains the unmodified `browser/vm.mjs`, the upstream
[Apache 2.0 license](LICENSE) and the compiled `build/web/cairo.wasm`.
The static build copies them to `/bench/` so deployments do not need a C
compiler. The lab runs seven programs with Rust proof references and
[generated inputs](../../sweep.ts) derived from the Bitwise program.

## Reproduce the VM

From the TStwo repository root, use Python 3, Git and Make.

```sh
src=$(mktemp -d)
git clone https://github.com/teddyjfpender/cairo-vm-c.git "$src"
git -C "$src" fetch origin refs/pull/50/head
git -C "$src" checkout --detach 827b055d7d135af3b141d80518c1ae2bb67ddb11
(
  cd "$src" &&
  python3 -m venv .venv &&
  . .venv/bin/activate &&
  python3 -m pip install ziglang==0.13.0 &&
  make wasm
)
cmp "$src/browser/vm.mjs" packages/app/vendor/cairo-vm-c/vm.mjs
cmp "$src/build/web/cairo.wasm" packages/app/vendor/cairo-vm-c/cairo.wasm
bun test bench/build-site.test.ts
```

The checks compare both artifacts and test full C and TypeScript VM outputs.
The pinned SHA-256 digests below were recorded on macOS with Zig 0.13.0.

| File | SHA-256 |
| --- | --- |
| `cairo.wasm` | `030ba54232685c1e59ff5de9cd0ba2c7e3a57281dcac7151bb6835970d2543c3` |
| `vm.mjs` | `fbe3e66cce1f37dbbeebef20c7ea1f998af4f1cbf3cb9d220026c081bebd99b9` |
