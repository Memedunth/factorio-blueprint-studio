//! Differential test of the search: every recorded layout has the geometry, tracks, cost and flaws of the TypeScript
//! router, and every recorded search ends in the same layout. Records: `tools/row-composer/parity/search/*.json.gz`,
//! written by `npm run rows:probe -- record-search`.

use fbs_rows::draft::Drafter;
use fbs_rows::geometry::Placement;
use fbs_rows::joint::{JointRouter, Selection, FLAW_TRACKS};
use fbs_rows::json::Json;
use fbs_rows::problem::Problem;
use fbs_rows::search::{evaluate, run, Request};
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;

fn records() -> Vec<(String, Json)> {
    let dir =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/row-composer/parity/search");
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .expect("records directory")
        .map(|entry| entry.expect("directory entry").path())
        .collect();
    files.sort();
    files
        .into_iter()
        .map(|path| {
            let mut text = String::new();
            GzDecoder::new(std::fs::File::open(&path).expect("open record"))
                .read_to_string(&mut text)
                .expect("gunzip record");
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            (name, Json::parse(&text).expect("parse record"))
        })
        .collect()
}

#[test]
fn every_recorded_layout_is_the_same() {
    let (mut problems, mut layouts, mut feasible, mut flawed) = (0, 0, 0, 0);
    for (name, record) in records() {
        let problem = Problem::from_json(record.field("problem").unwrap()).expect("problem");
        let dropped = record.int("dropped").unwrap();
        let passing = record.number("passing").unwrap();
        let mut router = JointRouter::new(&problem, dropped, passing, FLAW_TRACKS);
        let mut drafter = Drafter::default();
        problems += 1;
        for (index, state) in record.list("states").unwrap().iter().enumerate() {
            let placement =
                Placement::from_json(state.field("placement").unwrap(), &problem).unwrap();
            let selection =
                Selection::from_json(state.field("selection").unwrap(), &problem).unwrap();
            let found = evaluate(&problem, &mut router, &mut drafter, placement, selection);
            let at = format!("{name}, layout {index}");
            let machines: Vec<i32> = found
                .geometry
                .machines
                .iter()
                .flat_map(|placed| [placed.row, placed.x, placed.dy])
                .collect();
            assert_eq!(
                machines,
                state.field("machines").unwrap().ints().unwrap(),
                "{at}: geometry"
            );
            let assembly = &found.assembly;
            let tracks: Vec<i32> = assembly.channels.iter().map(|c| c.tracks).collect();
            assert_eq!(
                tracks,
                state.field("tracks").unwrap().ints().unwrap(),
                "{at}: tracks"
            );
            assert_eq!(
                (
                    assembly.width,
                    assembly.height,
                    assembly.cost,
                    assembly.feasible
                ),
                (
                    state.int("width").unwrap(),
                    state.int("height").unwrap(),
                    state.number("cost").unwrap(),
                    state.flag("feasible")
                ),
                "{at}"
            );
            assert_eq!(
                found.flaws,
                state.get("flaws").map(|flaws| flaws.as_int().unwrap()),
                "{at}: flaws"
            );
            layouts += 1;
            feasible += i32::from(assembly.feasible);
            flawed += i32::from(found.flaws.is_some_and(|flaws| flaws > 0));
        }
    }
    println!("{problems} problems, {layouts} layouts, {feasible} feasible, {flawed} with flaws");
    assert!(problems >= 8 && layouts >= 2_000 && feasible >= 500 && flawed >= 50);
}

#[test]
fn every_recorded_search_ends_in_the_same_layout() {
    let mut searches = 0;
    for (name, record) in records() {
        let problem = Problem::from_json(record.field("problem").unwrap()).expect("problem");
        for search in record.list("searches").unwrap() {
            let request = Request::from_json(search.field("options").unwrap(), &problem).unwrap();
            let at = format!("{name}, {:?}", request.options);
            let answer = Json::parse(&run(&problem, request).json).unwrap();
            for field in ["cost", "feasible", "placement", "selection", "choices"] {
                assert_eq!(answer.get(field), search.get(field), "{at}: {field}");
            }
            assert_eq!(
                answer.field("counters").unwrap().get("evaluated"),
                search.get("evaluated"),
                "{at}: evaluated"
            );
            searches += 1;
        }
    }
    println!("{searches} searches");
    assert!(searches >= 24);
}
