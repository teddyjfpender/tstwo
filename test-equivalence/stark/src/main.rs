//! Generate reference proofs or verify the corresponding files emitted by TypeScript.
use num_traits::Zero;
use std::{env, fs, path::Path};
use stwo_prover::{
    constraint_framework::{EvalAtRow, FrameworkComponent, FrameworkEval, TraceLocationAllocator},
    core::{
        air::Component,
        backend::BackendForChannel,
        backend::{
            simd::{column::BaseColumn, SimdBackend},
            Column,
        },
        channel::{Channel, MerkleChannel},
        fields::{m31::M31, qm31::QM31},
        fri::FriConfig,
        pcs::{CommitmentSchemeProver, CommitmentSchemeVerifier, PcsConfig},
        poly::circle::{CanonicCoset, CircleEvaluation, PolyOps},
        prover::{prove, verify},
        vcs::{blake2_merkle::Blake2sMerkleChannel, poseidon252_merkle::Poseidon252MerkleChannel},
    },
    examples::wide_fibonacci::WideFibonacciEval,
};

struct Spreadsheet(u32);
impl FrameworkEval for Spreadsheet {
    fn log_size(&self) -> u32 {
        self.0
    }
    fn max_constraint_log_degree_bound(&self) -> u32 {
        self.0 + 1
    }
    fn evaluate<E: EvalAtRow>(&self, mut eval: E) -> E {
        let a = eval.next_trace_mask();
        let b = eval.next_trace_mask();
        let c = eval.next_trace_mask();
        eval.add_constraint(a.clone() * b + a - c);
        eval
    }
}

struct Fixed;
impl FrameworkEval for Fixed {
    fn log_size(&self) -> u32 {
        6
    }
    fn max_constraint_log_degree_bound(&self) -> u32 {
        7
    }
    fn evaluate<E: EvalAtRow>(&self, mut eval: E) -> E {
        let index = eval.get_preprocessed_column(
            stwo_prover::constraint_framework::preprocessed_columns::PreProcessedColumnId {
                id: "index".into(),
            },
        );
        let a = eval.next_trace_mask();
        let b = eval.next_trace_mask();
        eval.add_constraint(index * a - b);
        eval
    }
}

struct Shift;
impl FrameworkEval for Shift {
    fn log_size(&self) -> u32 {
        6
    }
    fn max_constraint_log_degree_bound(&self) -> u32 {
        8
    }
    fn evaluate<E: EvalAtRow>(&self, mut eval: E) -> E {
        let [prev, here, next] = eval.next_interaction_mask(1, [-1, 0, 1]);
        let expected = eval.next_trace_mask();
        eval.add_constraint(prev * here * next - expected);
        eval
    }
}

fn run<MC: MerkleChannel, E: FrameworkEval + Sync>(
    name: &str,
    air: E,
    width: usize,
    config: PcsConfig,
) where
    SimdBackend: BackendForChannel<MC>,
    MC::H: serde::Serialize + serde::de::DeserializeOwned,
{
    let log = air.log_size();
    let sheet = name == "sheet";
    let comp = air.max_constraint_log_degree_bound();
    let component =
        FrameworkComponent::new(&mut TraceLocationAllocator::default(), air, QM31::zero());
    let file = format!("{name}.bin");
    let proof = if let Some(dir) = env::args().nth(1) {
        let bytes = fs::read(Path::new(&dir).join(file)).unwrap();
        let p = bincode::deserialize(&bytes).unwrap();
        assert_eq!(bincode::serialize(&p).unwrap(), bytes);
        p
    } else {
        let mut cols: Vec<_> = (0..width).map(|_| BaseColumn::zeros(1 << log)).collect();
        for r in 0..(1 << log) {
            if name == "shift" {
                // The trace is stored in bit-reversed circle order.
                let index = |i: usize| {
                    let natural = i.reverse_bits() >> (usize::BITS - log);
                    if natural < 32 {
                        2 * natural
                    } else {
                        127 - 2 * natural
                    }
                };
                let x = index(r);
                cols[0].set(r, M31::from(x + 1));
                cols[1].set(
                    r,
                    M31::from(((x + 63) % 64 + 1) * (x + 1) * ((x + 1) % 64 + 1)),
                );
                continue;
            }
            let (mut a, mut b) = if sheet {
                match r {
                    0 => (1, 5),
                    1 => (7, 11),
                    _ => (0, 0),
                }
            } else {
                (1, r)
            };
            for col in &mut cols {
                col.set(r, M31::from(a));
                (a, b) = (
                    b,
                    if sheet {
                        a * b + a
                    } else {
                        (a * a + b * b) % 2147483647
                    },
                );
            }
        }
        let start = std::time::Instant::now();
        let domain = CanonicCoset::new(log).circle_domain();
        let twiddles = SimdBackend::precompute_twiddles(
            CanonicCoset::new(comp + config.fri_config.log_blowup_factor)
                .circle_domain()
                .half_coset,
        );
        let mut pcs = CommitmentSchemeProver::<SimdBackend, MC>::new(config, &twiddles);
        let ch = &mut MC::C::default();
        let mut prep = pcs.tree_builder();
        if name == "fixed" {
            let mut col = BaseColumn::zeros(1 << log);
            for r in 0..(1 << log) {
                col.set(r, M31::from(r));
            }
            prep.extend_evals([CircleEvaluation::new(domain, col)]);
        }
        prep.commit(ch);
        if sheet {
            ch.mix_u64(log as u64);
        }
        let mut tree = pcs.tree_builder();
        tree.extend_evals(cols.into_iter().map(|c| CircleEvaluation::new(domain, c)));
        tree.commit(ch);
        let p = prove(&[&component], ch, pcs).unwrap();
        let bytes = bincode::serialize(&p).unwrap();
        eprintln!(
            "prove {name} {} {}",
            bytes.len(),
            start.elapsed().as_nanos()
        );
        fs::write(Path::new("vectors").join(file), bytes).unwrap();
        p
    };
    let start = std::time::Instant::now();
    let mut pcs = CommitmentSchemeVerifier::<MC>::new(config);
    let ch = &mut MC::C::default();
    let sizes = component.trace_log_degree_bounds();
    pcs.commit(proof.commitments[0], &sizes[0], ch);
    if sheet {
        ch.mix_u64(log as u64);
    }
    pcs.commit(proof.commitments[1], &sizes[1], ch);
    verify(&[&component], ch, &mut pcs, proof).unwrap();
    eprintln!("verified {name} {}", start.elapsed().as_nanos());
}

fn main() {
    let runs: usize = env::var("RUNS").map(|x| x.parse().unwrap()).unwrap_or(1);
    for _ in 0..runs {
        suite();
    }
}

fn suite() {
    run::<Blake2sMerkleChannel, _>(
        "fixed",
        Fixed,
        2,
        PcsConfig {
            pow_bits: 5,
            fri_config: FriConfig::new(0, 2, 7),
        },
    );
    run::<Blake2sMerkleChannel, _>(
        "wide",
        WideFibonacciEval::<16> { log_n_rows: 8 },
        16,
        PcsConfig {
            pow_bits: 8,
            fri_config: FriConfig::new(2, 3, 40),
        },
    );
    run::<Poseidon252MerkleChannel, _>(
        "poseidon",
        WideFibonacciEval::<5> { log_n_rows: 4 },
        5,
        PcsConfig {
            pow_bits: 3,
            fri_config: FriConfig::new(1, 1, 9),
        },
    );
    run::<Blake2sMerkleChannel, _>(
        "shift",
        Shift,
        2,
        PcsConfig {
            pow_bits: 0,
            fri_config: FriConfig::new(1, 1, 12),
        },
    );
    run::<Blake2sMerkleChannel, _>(
        "tiny",
        WideFibonacciEval::<4> { log_n_rows: 4 },
        4,
        PcsConfig {
            pow_bits: 0,
            fri_config: FriConfig::new(2, 1, 50),
        },
    );
    run::<Blake2sMerkleChannel, _>("sheet", Spreadsheet(4), 3, PcsConfig::default());
    run::<Blake2sMerkleChannel, _>(
        "fib",
        WideFibonacciEval::<100> { log_n_rows: 6 },
        100,
        PcsConfig::default(),
    );
    run::<Blake2sMerkleChannel, _>(
        "large",
        WideFibonacciEval::<8> { log_n_rows: 10 },
        8,
        PcsConfig {
            pow_bits: 8,
            fri_config: FriConfig::new(3, 2, 18),
        },
    );
}
