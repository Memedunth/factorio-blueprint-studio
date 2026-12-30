//! `validate_lane_flow_with_tiles` runs the lane simulation once for both outputs. On every recorded
//! blueprint its issues are bit for bit those of `validate_lane_flow`, and its tile flows are present exactly when an
//! issue is an error and then bit for bit those of `lane_flow_tiles`.

use fbs_validators::format::{BlueprintInput, ValidatorOutput};
use fbs_validators::replay::{parse, RecordedCase};
use fbs_validators::{lane_flow_tiles, validate_lane_flow, validate_lane_flow_with_tiles};
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;

/// Code and severity of each issue: `[issues, ports]`, then `[code, severity, entity, tx, ty, aux0, aux1, n, …n]`.
fn has_error(output: &ValidatorOutput) -> bool {
    let mut at = 2;
    for _ in 0..output.ints[0] {
        if output.ints[at + 1] == 2 {
            return true;
        }
        at += 8 + output.ints[at + 7] as usize;
    }
    false
}

fn same(a: &ValidatorOutput, b: &ValidatorOutput) -> bool {
    a.ints == b.ints
        && a.floats.len() == b.floats.len()
        && a.floats
            .iter()
            .zip(&b.floats)
            .all(|(x, y)| x.to_bits() == y.to_bits())
}

#[test]
fn one_simulation_gives_the_issues_and_the_tile_flows_of_separate_calls() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/validator-parity/cases");
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .expect("recordings directory")
        .map(|entry| entry.expect("directory entry").path())
        .filter(|path| path.to_string_lossy().ends_with(".bin.gz"))
        .collect();
    files.sort();
    let (mut cases, mut with_tiles) = (0, 0);
    for path in &files {
        let mut bytes = Vec::new();
        GzDecoder::new(std::fs::File::open(path).expect("open recording"))
            .read_to_end(&mut bytes)
            .expect("gunzip recording");
        let recorded: Vec<RecordedCase> = parse(&bytes).expect("parse recording");
        for case in &recorded {
            let bp = BlueprintInput::parse(&case.in_ints, &case.in_floats).expect("parse case");
            let issues = validate_lane_flow(&bp);
            let (combined, tiles) = validate_lane_flow_with_tiles(&bp);
            assert!(same(&combined, &issues), "{}: issues differ", case.name);
            assert_eq!(
                tiles.is_some(),
                has_error(&issues),
                "{}: tiles without an error or an error without tiles",
                case.name
            );
            if let Some(tiles) = tiles {
                assert!(
                    same(&tiles, &lane_flow_tiles(&bp)),
                    "{}: tile flows differ",
                    case.name
                );
                with_tiles += 1;
            }
            cases += 1;
        }
    }
    assert!(
        cases > 0 && with_tiles > 0,
        "{cases} cases, {with_tiles} with tile flows"
    );
}
