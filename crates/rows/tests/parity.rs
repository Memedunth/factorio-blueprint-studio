//! Differential test of step 2, item 5: the kernel gives the recorded answer of the TypeScript
//! `ChannelSolver` on every channel problem of short row composer searches. Recordings:
//! `tools/row-composer/parity/*.bin.gz`, written by `npm run rows:probe -- record-channels`.

use fbs_rows::replay::{parse, replay, Event};
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;

fn cases_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/row-composer/parity")
}

fn load(path: &PathBuf) -> Vec<Event> {
    let mut bytes = Vec::new();
    GzDecoder::new(std::fs::File::open(path).expect("open recording"))
        .read_to_end(&mut bytes)
        .expect("gunzip recording");
    parse(&bytes).expect("parse recording")
}

#[test]
fn kernel_matches_typescript_on_every_recorded_channel_problem() {
    let mut files: Vec<PathBuf> = std::fs::read_dir(cases_dir())
        .expect("recordings directory")
        .map(|entry| entry.expect("directory entry").path())
        .filter(|path| path.to_string_lossy().ends_with(".bin.gz"))
        .collect();
    files.sort();
    assert!(files.len() >= 3, "expected at least three recordings");
    let (mut limits, mut unsolvable, mut links) = (0, 0, 0);
    for path in &files {
        let events = load(path);
        links += events
            .iter()
            .filter(|event| matches!(event, Event::Solve { links, .. } if !links.is_empty()))
            .count();
        let result = replay(&events).expect("replay");
        assert!(result.solves > 0, "{} holds no problems", path.display());
        assert!(
            result.solved > 0,
            "{} holds no solved problems",
            path.display()
        );
        limits += result.limits;
        unsolvable += result.unsolvable;
        if let Some(first) = result.mismatches.first() {
            panic!(
                "{}: {} of {} problems differ; first is call {}:\n expected {:?}\n actual   {:?}",
                path.display(),
                result.mismatches.len(),
                result.solves,
                first.call,
                first.expected,
                first.actual
            );
        }
        println!(
            "{}: {} problems, {} solved, {} unsolvable, {} node limits",
            path.file_name().unwrap().to_string_lossy(),
            result.solves,
            result.solved,
            result.unsolvable,
            result.limits
        );
    }
    // The recordings must reach every branch the search depends on.
    assert!(limits > 0, "no recorded problem hit the node limit");
    assert!(unsolvable > 0, "no recorded problem is unsolvable");
    assert!(links > 0, "no recorded problem has links between tracks");
}
