# Cairo VM C for the benchmark worker

The [upstream browser bridge](https://github.com/teddyjfpender/cairo-vm-c/tree/827b055d7d135af3b141d80518c1ae2bb67ddb11/browser)
from [PR #50](https://github.com/teddyjfpender/cairo-vm-c/pull/50) exports Cairo Zero
execution as segmented memory and a terminal trace. The worker passes this
output to the TStwo prover. An independent TypeScript interpreter replays
the original program during verification.

The original `cairo.wasm` executes the seven standard fixtures and Bitwise
sweeps. The [local patch](book.patch) raises the capacity of a second
build, `book.wasm`, for larger benchmarks and adds an exported word limit.
The patched JS bridge checks the selected module's capacity before writing
any code. Both builds run the same instruction handlers and builtin checks.
The static build serves these files and the [Apache 2.0 license](LICENSE)
under `/bench/`. Deployment needs no C compiler.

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
cmp "$src/build/web/cairo.wasm" packages/app/vendor/cairo-vm-c/cairo.wasm
git -C "$src" apply "$PWD/packages/app/vendor/cairo-vm-c/book.patch"
(cd "$src" && . .venv/bin/activate && make wasm)
cmp "$src/browser/vm.mjs" packages/app/vendor/cairo-vm-c/vm.mjs
cmp "$src/build/web/cairo.wasm" packages/app/vendor/cairo-vm-c/book.wasm
bun test bench/build-site.test.ts packages/app/book-*.test.ts
```

The checks compare all three artifacts and test full C and TypeScript VM outputs.
The pinned SHA-256 digests below were recorded on macOS with Zig 0.13.0.

| File | SHA-256 |
| --- | --- |
| `cairo.wasm` | `030ba54232685c1e59ff5de9cd0ba2c7e3a57281dcac7151bb6835970d2543c3` |
| `book.wasm` | `2ac2961893489241ead3b728c4c61bc83bb4186c96f694c7ed5ae50c4c859042` |
| `vm.mjs` | `dc408a4dd4b27b65c8b8ec089d3fcea014ee688c06409f3dd8c8ad8b83af3cd9` |
