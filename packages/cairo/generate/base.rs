use std::{fs, io::Write};
use stwo_cairo_prover::witness::{cairo::CairoClaimGenerator, utils::TreeBuilder};
use stwo_prover::core::{
    backend::simd::SimdBackend,
    fields::m31::M31,
    pcs::TreeSubspan,
    poly::{circle::CircleEvaluation, BitReversedOrder},
};
struct Sink(fs::File, usize);
impl TreeBuilder<SimdBackend> for Sink {
    fn extend_evals(
        &mut self,
        columns: impl IntoIterator<Item = CircleEvaluation<SimdBackend, M31, BitReversedOrder>>,
    ) -> TreeSubspan {
        let start = self.1;
        for col in columns {
            let v = col.values.into_cpu_vec();
            self.0.write_all(&(v.len() as u32).to_le_bytes()).unwrap();
            self.0
                .write_all(unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), 4 * v.len()) })
                .unwrap();
            self.1 += 1;
        }
        TreeSubspan {
            tree_index: 1,
            col_start: start,
            col_end: self.1,
        }
    }
}
fn main() {
    let arg = std::env::args().nth(1).unwrap();
    let mut out = Sink(fs::File::create(format!("{arg}.trace")).unwrap(), 0);
    let input = serde_json::from_slice(&fs::read(&arg).unwrap()).unwrap();
    let (claim, _) = CairoClaimGenerator::new(input).write_trace(&mut out);
    fs::write(format!("{arg}.claim"), serde_json::to_vec(&claim).unwrap()).unwrap();
}
