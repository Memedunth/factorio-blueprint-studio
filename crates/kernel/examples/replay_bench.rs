//! timing of the native kernel: replays each recording five times (state changes and searches, as the
//! engine would feed them) and prints the median, one JSON line per recording. Outputs are checked on every run.
//!
//! `cargo run --release -p fbs-kernel --example replay_bench -- <recording.bin.gz> …`

use fbs_kernel::replay::{parse, Event};
use fbs_kernel::route::{Corridor, Kernel};
use flate2::read::GzDecoder;
use std::io::Read;
use std::time::Instant;

const RUNS: usize = 5;

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

/// One replay: total time and the part spent in searches, in milliseconds.
fn run(events: &[Event], kernel: &mut Kernel) -> (f64, f64) {
    let started = Instant::now();
    let mut searching = 0.0;
    let mut corridors: Vec<Option<Corridor>> = Vec::new();
    for event in events {
        match event {
            Event::Corridor {
                id,
                width,
                height,
                columns,
            } => {
                let id = *id as usize;
                if corridors.len() <= id {
                    corridors.resize(id + 1, None);
                }
                corridors[id] = Some(Corridor::new(*width, *height, *columns));
            }
            Event::Diff {
                id,
                array,
                indices,
                values,
            } => {
                let corridor = corridors[*id as usize].as_mut().expect("known corridor");
                corridor
                    .apply(*array, indices, values)
                    .expect("state change");
            }
            Event::Search {
                id,
                ints,
                floats,
                expected,
            } => {
                let corridor = corridors[*id as usize].as_ref().expect("known corridor");
                let at = Instant::now();
                let output = kernel
                    .search_words(corridor, ints, floats)
                    .expect("search")
                    .to_words();
                searching += at.elapsed().as_secs_f64() * 1e3;
                assert_eq!(
                    &output, expected,
                    "kernel output differs from the recording"
                );
            }
        }
    }
    (started.elapsed().as_secs_f64() * 1e3, searching)
}

fn main() {
    for path in std::env::args().skip(1) {
        let mut bytes = Vec::new();
        GzDecoder::new(std::fs::File::open(&path).expect("open recording"))
            .read_to_end(&mut bytes)
            .expect("gunzip recording");
        let events = parse(&bytes).expect("parse recording");
        let searches = events
            .iter()
            .filter(|event| matches!(event, Event::Search { .. }))
            .count();
        let mut kernel = Kernel::new();
        let (mut totals, mut searching) = (Vec::new(), Vec::new());
        for _ in 0..RUNS {
            let (total, search) = run(&events, &mut kernel);
            totals.push(total);
            searching.push(search);
        }
        let name = std::path::Path::new(&path)
            .file_name()
            .map(|name| name.to_string_lossy().replace(".bin.gz", ""))
            .unwrap_or_default();
        println!(
            "{{\"id\":\"{name}\",\"searches\":{searches},\"runs\":{RUNS},\"ms\":{:.1},\"searchMs\":{:.1},\"allMs\":{:?}}}",
            median(totals.clone()),
            median(searching),
            totals.iter().map(|value| (value * 10.0).round() / 10.0).collect::<Vec<_>>()
        );
    }
}
