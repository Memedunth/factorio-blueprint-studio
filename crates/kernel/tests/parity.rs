//! Differential test: the kernel gives the recorded output of the TypeScript module
//! (`CompactCorridor.search` with `findRoute`) on every search of the scoreboard scenarios.
//! Recordings: `tools/kernel-parity/cases/*.bin.gz`, written by `npm run kernel:record`.

use fbs_kernel::replay::{parse, replay, Event};
use fbs_kernel::route::Kernel;
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;

fn cases_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/kernel-parity/cases")
}

fn load(path: &PathBuf) -> Vec<Event> {
    let mut bytes = Vec::new();
    GzDecoder::new(std::fs::File::open(path).expect("open recording"))
        .read_to_end(&mut bytes)
        .expect("gunzip recording");
    parse(&bytes).expect("parse recording")
}

#[test]
fn kernel_matches_typescript_on_every_recorded_search() {
    let mut files: Vec<PathBuf> = std::fs::read_dir(cases_dir())
        .expect("recordings directory")
        .map(|entry| entry.expect("directory entry").path())
        .filter(|path| path.to_string_lossy().ends_with(".bin.gz"))
        .collect();
    files.sort();
    let names: Vec<String> = files
        .iter()
        .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    for scenario in [
        "pu2-red-compact-d1",
        "chemical-pack-red-compact",
        "production-pack-red-compact",
        "research1-red-compact",
    ] {
        assert!(
            names.contains(&format!("{scenario}.bin.gz")),
            "missing recording of {scenario}"
        );
    }
    let mut kernel = Kernel::new();
    for path in &files {
        let events = load(path);
        let result = replay(&events, &mut kernel).expect("replay");
        assert!(result.searches > 0, "{} holds no searches", path.display());
        assert!(result.found > 0, "{} holds no found routes", path.display());
        if let Some(first) = result.mismatches.first() {
            panic!(
                "{}: {} of {} searches differ; first is search {}:\n expected {:?}\n actual   {:?}",
                path.display(),
                result.mismatches.len(),
                result.searches,
                first.search,
                &first.expected[..first.expected.len().min(12)],
                &first.actual[..first.actual.len().min(12)]
            );
        }
    }
}
