# Stwo spreadsheet interoperability

Run `bun typescript-examples/05_proving_an_air.ts` here to prove and verify the spreadsheet.
Run `bun test tests-vector` to compare each intermediate trace with the saved Rust evaluations and the final proof with the pinned Rust bincode.
The example uses typed columns and a single AIR. The Rust vector generator remains available via `./generate_comprehensive_vectors.sh`.
