<div align="center">

![TStwo](./public/images/tstwo.png)

<a href="https://github.com/teddyjfpender/tstwo/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/teddyjfpender/tstwo/ci.yml?style=for-the-badge" height="30"></a>
<a href="https://codecov.io/gh/teddyjfpender/tstwo"><img src="https://img.shields.io/codecov/c/github/teddyjfpender/tstwo?style=for-the-badge&logo=codecov" height="30"/></a>
<a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-brightgreen.svg?style=for-the-badge" alt="License" height="30"></a>
</div>

<div align="center">
  <h1>TStwo</h1>
</div>

TStwo implements a Circle STARK prover and verifier in TypeScript. It targets the
[Stwo revision pinned by this repository](https://github.com/starkware-libs/stwo/tree/7452572803436df0674ab2c7c619568949757591).
The core runs without Rust or WebAssembly. Eight checked-in Rust proofs exercise
both BLAKE2s and Poseidon252. See the [compatibility and performance report](PROVER_IMPLEMENTATION_SUMMARY.md)
for measured results and limitations.

## Prove a constraint

This small example checks that each row satisfies `a * b + a = c`. Its parameters
are for interoperability tests only. The implementation has not been audited.

```ts
import { prove, verify, traceCommitment, type Air } from '@tstwo/core';

const air: Air = {
  logSize: () => 4,
  maxConstraintLogDegreeBound: () => 5,
  evaluate(row) {
    const a = row.nextTraceMask();
    const b = row.nextTraceMask();
    const c = row.nextTraceMask();
    row.addConstraint(a.mul(b).add(a).sub(c));
  },
};
const trace = [[1, 7], [5, 11], [6, 84]].map(values => {
  const column = new Uint32Array(16);
  column.set(values);
  return column;
});
const options = {
  powBits: 5, logBlowup: 1, queries: 3, logLast: 0,
  mixLogSize: true, traceRoot: traceCommitment(trace, 1),
};
const proof = prove(air, trace, options);
if (!verify(air, proof, options)) throw new Error('Invalid proof');
```

Supply columns of canonical M31 elements in Stwo's bit-reversed circle order.
Each call to `nextTraceMask()` or `nextMask(offsets)` consumes one column.
Offsets refer to cyclic rows in coset order. The [test cases](test-equivalence/stark/cases.ts)
show shifted masks, public columns, wide Fibonacci traces and channel selection.

The verifier supplies the AIR and options independently. Without `traceRoot`,
verification checks the AIR against the trace commitment in the proof. To bind
the proof to a specific commitment, supply the expected root from a trusted source.
For `row.preprocessed(id)`, pass public columns in first-use order as the fourth
argument to `prove` and pin their `preprocessedRoot` in both calls. Use
`verifyOrThrow` for diagnostics. Select `hash: 'poseidon252'` for Poseidon252
and use the same channel when computing roots.

## Build and test

```sh
bun install --frozen-lockfile
bun run build
bun run lint
bun run test
bun run coverage
bun run bench:proof
```

The normal tests use the checked-in vectors. To regenerate them with Rust, check
for changes and verify fresh TypeScript proofs through Rust, start from a clean
checkout with rustup installed.

```sh
git submodule update --init rust-reference/stwo
rustup toolchain install nightly-2025-04-06 --profile minimal
bun run parity
```

Use `bun run dev` for the app. The core build emits JavaScript and declarations
in `packages/core/dist`.

## License

[MIT](LICENSE.md)
