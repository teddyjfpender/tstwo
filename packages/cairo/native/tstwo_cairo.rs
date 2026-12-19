// This driver builds in the pinned stwo-cairo workspace. No changes to the
// upstream CPU prover, verifier, VM, proof format or AIR are required.
use cairo_air::{verifier::verify_cairo, CairoProof};
use cairo_vm::{
    cairo_run::{cairo_run, CairoRunConfig},
    hint_processor::builtin_hint_processor::builtin_hint_processor_definition::BuiltinHintProcessor,
    types::layout_name::LayoutName,
};
use std::{env, fs, time::Instant};
use stwo_cairo_adapter::{test_utils::run_program_and_adapter, ProverInput};
use stwo_cairo_prover::prover::{prove_cairo, ChannelHash, ProverParameters};
use stwo_prover::core::vcs::blake2_merkle::{Blake2sMerkleChannel as MC, Blake2sMerkleHasher};

// Optional Linux out-of-core scratch. Use unnamed files only, in a
// caller-provided disk-backed working directory. mmap supplies page alignment.
// Allocation and deallocation choose the same allocator from Layout alone.
#[cfg(target_os = "linux")]
mod scratch {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::sync::atomic::{AtomicBool, Ordering};
    pub static ENABLED: AtomicBool = AtomicBool::new(false);
    pub struct Alloc;
    fn mapped(layout: Layout) -> bool {
        layout.size() >= 64 << 20 && layout.align() <= 4096 && ENABLED.load(Ordering::Relaxed)
    }
    unsafe impl GlobalAlloc for Alloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            if !mapped(layout) {
                return System.alloc(layout);
            }
            let fd = libc::open(
                c".".as_ptr(),
                libc::O_TMPFILE | libc::O_RDWR | libc::O_CLOEXEC,
                0o600,
            );
            if fd < 0 {
                return std::ptr::null_mut();
            }
            if libc::posix_fallocate(fd, 0, layout.size() as libc::off_t) != 0 {
                libc::close(fd);
                return std::ptr::null_mut();
            }
            let p = libc::mmap(
                std::ptr::null_mut(),
                layout.size(),
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd,
                0,
            );
            libc::close(fd);
            if p == libc::MAP_FAILED {
                std::ptr::null_mut()
            } else {
                p.cast()
            }
        }
        unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
            if mapped(layout) {
                libc::munmap(p.cast(), layout.size());
            } else {
                System.dealloc(p, layout)
            }
        }
    }
    #[global_allocator]
    static ALLOC: Alloc = Alloc;
}
fn main() {
    #[cfg(target_os = "linux")]
    if env::var_os("TSTWO_DISK_SCRATCH").is_some() {
        scratch::ENABLED.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    let args = env::args().collect::<Vec<_>>();
    let [_, command, input, output, params] = args.as_slice() else {
        panic!("expected command, input, output and parameter path")
    };
    let data = fs::read(input).unwrap();
    let start = Instant::now();
    if command == "vm" {
        let runner = cairo_run(
            &data,
            &CairoRunConfig {
                entrypoint: "main",
                trace_enabled: true,
                relocate_mem: false,
                layout: LayoutName::all_cairo_stwo,
                proof_mode: true,
                secure_run: None,
                allow_missing_builtins: None,
                dynamic_layout_params: None,
                disable_trace_padding: true,
            },
            &mut BuiltinHintProcessor::new_empty(),
        )
        .unwrap();
        let info = runner.get_prover_input_info().unwrap();
        fs::write(output, serde_json::to_vec(&info).unwrap()).unwrap();
        return;
    }
    if command == "adapt" {
        let mut witness = run_program_and_adapter(&data);
        witness.inst_cache.sort_by_key(|(addr, _)| *addr);
        fs::write(output, serde_json::to_vec(&witness).unwrap()).unwrap();
        return;
    }
    if command == "adapter-bench" {
        use cairo_vm::vm::runners::cairo_runner::ProverInputInfo;
        use stwo_cairo_adapter::adapter::adapter;
        let mut times = Vec::new();
        for i in 0..35 {
            let mut v: ProverInputInfo = serde_json::from_slice(&data).unwrap();
            let t = Instant::now();
            let mut witness = adapter(&mut v).unwrap();
            witness.inst_cache.sort_by_key(|(addr, _)| *addr);
            let elapsed = t.elapsed().as_nanos();
            std::hint::black_box(witness);
            if i >= 5 {
                times.push(elapsed);
            }
        }
        fs::write(output, serde_json::to_vec(&times).unwrap()).unwrap();
        return;
    }
    let config: ProverParameters = serde_json::from_slice(&fs::read(params).unwrap()).unwrap();
    assert!(matches!(config.channel_hash, ChannelHash::Blake2s));
    let pcs = config.pcs_config;
    let pp = config.preprocessed_trace;
    let proof: CairoProof<Blake2sMerkleHasher> = if command == "verify-bin" {
        let decoded: CairoProof<Blake2sMerkleHasher> = bincode::deserialize(&data).unwrap();
        assert_eq!(bincode::serialize(&decoded).unwrap(), data);
        decoded
    } else if command == "verify" {
        serde_json::from_slice(&data).unwrap()
    } else {
        let witness: ProverInput = match command.as_str() {
            "prove" => serde_json::from_slice(&data).unwrap(),
            "direct" => run_program_and_adapter(&data),
            _ => panic!("unknown command"),
        };
        prove_cairo::<MC>(witness, pcs, pp).unwrap()
    };
    assert_eq!(
        serde_json::to_vec(&proof.stark_proof.config).unwrap(),
        serde_json::to_vec(&pcs).unwrap()
    );
    let mut sizes = proof.claim.log_sizes();
    sizes[0] = pp.to_preprocessed_trace().log_sizes();
    fs::write(
        format!("{output}.sizes"),
        serde_json::to_vec(&sizes).unwrap(),
    )
    .unwrap();
    let bytes = serde_json::to_vec(&proof).unwrap();
    if command != "verify-bin" {
        fs::write(
            format!("{output}.full.bin"),
            bincode::serialize(&proof).unwrap(),
        )
        .unwrap();
    }
    let stark_bytes = bincode::serialize(&proof.stark_proof).unwrap();
    let verify_start = Instant::now();
    verify_cairo::<MC>(proof, pcs, pp).unwrap();
    if command != "verify" && command != "verify-bin" {
        fs::write(output, bytes).unwrap();
        fs::write(format!("{output}.bin"), stark_bytes).unwrap();
    }
    eprintln!(
        "{} elapsed {:?}, verify {:?}",
        command,
        start.elapsed(),
        verify_start.elapsed()
    );
}
