//! Native times of the cases in a recording (`RailRecorder` of `tools/rail-junctions/src/kernel.ts`, not packed):
//! `cargo run --release -p fbs-railway --example bench -- <file>`. One line per case: median milliseconds of 5 runs.
//! `npm run rail:bench` writes the file and compares the times with TypeScript and WASM.

use fbs_railway::replay::{parse, run};
use std::time::Instant;

const RUNS: usize = 5;
/// Short cases repeat until a run takes this long.
const RUN_MS: f64 = 10.0;

fn main() {
    let path = std::env::args().nth(1).expect("path of the recording");
    let recording = parse(&std::fs::read(path).expect("read the recording")).expect("parse");
    for (number, case) in recording.cases.iter().enumerate() {
        let mut times: Vec<f64> = (0..RUNS)
            .map(|_| {
                let started = Instant::now();
                let mut repeats = 0;
                loop {
                    let answer = run(&recording, case).expect("a valid case");
                    assert!(
                        answer == recording.lists[case.answer],
                        "case {number} differs"
                    );
                    repeats += 1;
                    let spent = started.elapsed().as_secs_f64() * 1000.0;
                    if spent >= RUN_MS {
                        return spent / f64::from(repeats);
                    }
                }
            })
            .collect();
        times.sort_by(f64::total_cmp);
        println!("{}", times[RUNS / 2]);
    }
}
