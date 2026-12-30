//! Differential test: Rust `fbs-validators` matches TypeScript `LaneFlowValidationRule`,
//! `SteadyStateOverdrawRule`, `BeltRoutingRule`, `WarmupTimeRule` and `ThroughputValidationRule` on every recorded scoreboard, ingame-verify,
//! rejected-candidate, synthetic edge-case and catalyst-loop blueprint.
//! Recordings: `tools/validator-parity/cases/*.bin.gz`, written by `npm run validators:record`.

use fbs_validators::replay::{parse, replay, RecordedCase};
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;

fn cases_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/validator-parity/cases")
}

fn load(path: &PathBuf) -> Vec<RecordedCase> {
    let mut bytes = Vec::new();
    GzDecoder::new(std::fs::File::open(path).expect("open recording"))
        .read_to_end(&mut bytes)
        .expect("gunzip recording");
    parse(&bytes).expect("parse recording")
}

#[test]
fn validators_match_typescript_on_every_recorded_case() {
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
    for required in [
        "engine-bench.bin.gz",
        "ingame-verify.bin.gz",
        "rejected-candidates.bin.gz",
        "synthetic-edge-cases.bin.gz",
        "catalyst-loops.bin.gz",
    ] {
        assert!(names.contains(&required.to_string()), "missing {required}");
    }

    let mut total_cases = 0usize;
    let mut total_lf_issues = 0usize;
    let mut total_ss_issues = 0usize;
    let mut total_br_issues = 0usize;
    let mut total_wu_issues = 0usize;
    let mut total_wu_findings = 0usize;
    let mut total_tp_issues = 0usize;
    for path in &files {
        let cases = load(path);
        let summary = replay(&cases).expect("replay");
        assert!(summary.cases > 0, "{} holds no cases", path.display());
        if let Some(first) = summary.mismatches.first() {
            panic!(
                "{}: {} of {} cases differ; first is #{} ({}, {}):\n{}",
                path.display(),
                summary.mismatches.len(),
                summary.cases,
                first.index,
                first.name,
                first.rule,
                first.reason
            );
        }
        total_cases += summary.cases;
        total_lf_issues += summary.lane_flow_issues;
        total_ss_issues += summary.steady_state_issues;
        total_br_issues += summary.belt_routing_issues;
        total_wu_issues += summary.warmup_issues;
        total_wu_findings += summary.warmup_findings;
        total_tp_issues += summary.throughput_issues;
    }
    assert!(total_cases > 0);
    assert!(
        total_lf_issues > 0,
        "expected lane_flow issues in recordings"
    );
    assert!(
        total_ss_issues > 0,
        "expected steady_state issues in recordings"
    );
    assert!(
        total_br_issues > 0,
        "expected belt_routing issues in recordings"
    );
    assert!(total_wu_issues > 0, "expected warmup issues in recordings");
    assert!(
        total_wu_findings > total_wu_issues,
        "expected warmup findings below the limit in recordings"
    );
    assert!(
        total_tp_issues > 0,
        "expected throughput issues in recordings"
    );
}
