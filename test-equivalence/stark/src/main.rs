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
    mixed();
    state();
    gkr();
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

// Only the inner StarkProof has an upstream bincode encoding. Keep the outer
// application claims separate and bind the public endpoints in both verifiers.
fn exchange(name: &str, bytes: Vec<u8>) -> Vec<u8> {
    if let Some(dir) = env::args().nth(1) {
        let ts = fs::read(Path::new(&dir).join(name)).unwrap();
        assert_eq!(ts, bytes, "wire mismatch for {name}");
        ts
    } else {
        fs::write(Path::new("vectors").join(name), &bytes).unwrap();
        bytes
    }
}
fn state() {
    use stwo_prover::examples::state_machine::{prove_state_machine, verify_state_machine};
    let config = PcsConfig {
        pow_bits: 5,
        fri_config: FriConfig::new(1, 2, 12),
    };
    let (components, mut p, _) = prove_state_machine(
        7,
        [M31::from(17), M31::from(12)],
        config,
        &mut Default::default(),
        false,
    );
    let bytes = exchange("state.bin", bincode::serialize(&p.stark_proof).unwrap());
    let claims = exchange(
        "state.claims",
        bincode::serialize(&[p.stmt1.x_axis_claimed_sum, p.stmt1.y_axis_claimed_sum]).unwrap(),
    );
    [p.stmt1.x_axis_claimed_sum, p.stmt1.y_axis_claimed_sum] =
        bincode::deserialize(&claims).unwrap();
    p.stark_proof = bincode::deserialize(&bytes).unwrap();
    verify_state_machine(&mut Default::default(), components, p).unwrap();
    eprintln!("verified mixed LogUp state machine");
}
fn mixed() {
    use stwo_prover::core::{air::ComponentProver, channel::Blake2sChannel};
    let config = PcsConfig {
        pow_bits: 4,
        fri_config: FriConfig::new(1, 2, 15),
    };
    let tw = SimdBackend::precompute_twiddles(CanonicCoset::new(11).circle_domain().half_coset);
    let mut ch = Blake2sChannel::default();
    let mut pcs = CommitmentSchemeProver::<SimdBackend, Blake2sMerkleChannel>::new(config, &tw);
    pcs.tree_builder().commit(&mut ch);
    let mut a = TraceLocationAllocator::default();
    let mut builder = pcs.tree_builder();
    let mut comps = vec![];
    let mut logs = vec![];
    for l in [5, 8, 6, 5] {
        let mut cols = vec![BaseColumn::zeros(1 << l); 4];
        for r in 0..(1 << l) {
            let (mut a, mut b) = (1, r);
            for col in &mut cols {
                col.set(r, M31::from(a));
                (a, b) = (b, (a * a + b * b) % 2147483647);
            }
        }
        logs.extend([l; 4]);
        builder.extend_evals(
            cols.into_iter()
                .map(|col| CircleEvaluation::new(CanonicCoset::new(l).circle_domain(), col)),
        );
        comps.push(FrameworkComponent::new(
            &mut a,
            WideFibonacciEval::<4> { log_n_rows: l },
            QM31::zero(),
        ));
    }
    builder.commit(&mut ch);
    let proof = prove(
        &comps
            .iter()
            .map(|c| c as &dyn ComponentProver<SimdBackend>)
            .collect::<Vec<_>>(),
        &mut ch,
        pcs,
    )
    .unwrap();
    let bytes = exchange("mixed.bin", bincode::serialize(&proof).unwrap());
    let mut ch = Blake2sChannel::default();
    let mut v = CommitmentSchemeVerifier::<Blake2sMerkleChannel>::new(config);
    v.commit(proof.commitments[0], &[], &mut ch);
    v.commit(proof.commitments[1], &logs, &mut ch);
    verify(
        &comps
            .iter()
            .map(|c| c as &dyn Component)
            .collect::<Vec<_>>(),
        &mut ch,
        &mut v,
        bincode::deserialize(&bytes).unwrap(),
    )
    .unwrap();
    eprintln!("verified mixed Fibonacci");
}

fn gkr() {
    use stwo_prover::core::{
        backend::CpuBackend,
        channel::Blake2sChannel,
        lookups::{
            gkr_prover::{prove_batch, Layer},
            gkr_verifier::{partially_verify_batch, Gate, GkrBatchProof, GkrMask},
            mle::Mle,
            sumcheck::SumcheckProof,
            utils::UnivariatePoly,
        },
    };
    let values = |n: usize, seed: usize| {
        Mle::<CpuBackend, QM31>::new(
            (0..n)
                .map(|i| QM31::from_u32_unchecked((seed + i) as u32, (i + 2) as u32, 5, 9))
                .collect(),
        )
    };
    let layers = vec![
        Layer::GrandProduct(values(32, 2)),
        Layer::LogUpGeneric {
            numerators: values(8, 8),
            denominators: values(8, 91),
        },
        Layer::LogUpSingles {
            denominators: values(16, 21),
        },
        Layer::LogUpMultiplicities {
            numerators: Mle::new((0..16).map(M31::from).collect()),
            denominators: values(16, 48),
        },
    ];
    let (p, artifact) = prove_batch(&mut Blake2sChannel::default(), layers);
    // GkrBatchProof does not derive Serialize upstream. Use the public fields in
    // declaration order and fixed pairs for masks, via a local bincode projection.
    type Wire = (
        Vec<Vec<Vec<QM31>>>,
        Vec<Vec<Vec<[QM31; 2]>>>,
        Vec<Vec<QM31>>,
    );
    let wire: Wire = (
        p.sumcheck_proofs
            .iter()
            .map(|s| s.round_polys.iter().map(|p| p.to_vec()).collect())
            .collect(),
        p.layer_masks_by_instance
            .iter()
            .map(|v| v.iter().map(|m| m.columns().to_vec()).collect())
            .collect(),
        p.output_claims_by_instance,
    );
    let bytes = exchange("gkr.bin", bincode::serialize(&wire).unwrap());
    let (rounds, masks, outputs): Wire = bincode::deserialize(&bytes).unwrap();
    let proof = GkrBatchProof {
        sumcheck_proofs: rounds
            .into_iter()
            .map(|rs| SumcheckProof {
                round_polys: rs.into_iter().map(UnivariatePoly::new).collect(),
            })
            .collect(),
        layer_masks_by_instance: masks
            .into_iter()
            .map(|ms| ms.into_iter().map(GkrMask::new).collect())
            .collect(),
        output_claims_by_instance: outputs,
    };
    let verified = partially_verify_batch(
        vec![Gate::GrandProduct, Gate::LogUp, Gate::LogUp, Gate::LogUp],
        &proof,
        &mut Blake2sChannel::default(),
    )
    .unwrap();
    assert_eq!(verified.ood_point, artifact.ood_point);
    assert_eq!(
        verified.claims_to_verify_by_instance,
        artifact.claims_to_verify_by_instance
    );
    eprintln!("verified GKR batch");
}
