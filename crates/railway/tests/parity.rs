//! Differential test: the kernel gives the recorded answer of the TypeScript modules on every case.
//! Recordings: `tools/rail-junctions/parity/*.bin.gz`, written by `npm run rail:parity:record`.

use fbs_railway::replay::{parse, run, Function, Recording};
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;

/// Replays one recording and returns it with the statuses (first words) of its answers.
fn replay(name: &str, function: Function) -> (Recording, Vec<Option<i32>>) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tools/rail-junctions/parity")
        .join(name);
    let mut bytes = Vec::new();
    GzDecoder::new(std::fs::File::open(path).expect("open recording"))
        .read_to_end(&mut bytes)
        .expect("gunzip recording");
    let recording = parse(&bytes).expect("parse recording");
    let mut statuses = Vec::new();
    for (number, case) in recording.cases.iter().enumerate() {
        assert_eq!(case.function, function);
        let expected = &recording.lists[case.answer];
        let actual = run(&recording, case).expect("a valid case");
        assert_eq!(&actual, expected, "{name}: case {number} differs");
        statuses.push(expected.first().copied());
    }
    (recording, statuses)
}

fn count(statuses: &[Option<i32>], status: Option<i32>) -> usize {
    statuses.iter().filter(|&&found| found == status).count()
}

#[test]
fn flow_matches_typescript() {
    let (_, statuses) = replay("flow.bin.gz", Function::SimulateFlow);
    assert!(statuses.len() >= 60);
    assert!(count(&statuses, Some(0)) >= 30, "too few runs to the end");
    assert!(count(&statuses, Some(1)) >= 1, "no stuck traffic");
}

#[test]
fn deadlock_matches_typescript() {
    let (recording, statuses) = replay("deadlock.bin.gz", Function::FindDeadlock);
    assert!(statuses.len() >= 60);
    assert!(count(&statuses, Some(0)) >= 5, "no safe problems");
    assert!(count(&statuses, Some(1)) >= 20, "too few deadlocks");
    assert!(count(&statuses, Some(2)) >= 5, "no limits");
    let largest = recording
        .cases
        .iter()
        .map(|case| &recording.lists[case.answer])
        .filter(|answer| answer[0] == 1)
        .map(|answer| answer[1])
        .max();
    assert!(largest >= Some(4), "only deadlocks of two or three trains");
}

#[test]
fn layout_problem_matches_typescript() {
    let (_, statuses) = replay("layout.bin.gz", Function::LayoutProblem);
    assert!(statuses.len() >= 40);
    assert!(count(&statuses, None) >= 5, "no unprotected routes");
}

#[test]
fn search_matches_typescript() {
    let (recording, statuses) = replay("search.bin.gz", Function::SearchSignals);
    assert!(statuses.len() >= 6);
    let stopped = |wanted: i32| {
        recording
            .cases
            .iter()
            .any(|case| recording.lists[case.answer][2] == wanted)
    };
    assert!(stopped(0) && stopped(1), "one of the endings is missing");
}
