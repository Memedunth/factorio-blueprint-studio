//! Native replay time of the recordings: `cargo run --release -p fbs-rows --example channel_bench [-- <name part>]`.

use fbs_rows::replay::{parse, replay};
use flate2::read::GzDecoder;
use std::io::Read;
use std::path::PathBuf;
use std::time::Instant;

fn main() {
    let filter = std::env::args().nth(1).unwrap_or_default();
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/row-composer/parity");
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .expect("recordings directory")
        .map(|entry| entry.expect("directory entry").path())
        .filter(|path| {
            let name = path.to_string_lossy();
            name.ends_with(".bin.gz") && name.contains(&filter)
        })
        .collect();
    files.sort();
    for path in files {
        let mut bytes = Vec::new();
        GzDecoder::new(std::fs::File::open(&path).expect("open recording"))
            .read_to_end(&mut bytes)
            .expect("gunzip recording");
        let events = parse(&bytes).expect("parse recording");
        let mut times = Vec::new();
        for _ in 0..5 {
            let started = Instant::now();
            let result = replay(&events).expect("replay");
            times.push(started.elapsed().as_secs_f64() * 1000.0);
            assert!(result.mismatches.is_empty(), "{} differs", path.display());
        }
        times.sort_by(f64::total_cmp);
        println!(
            "{}: median {:.1} ms",
            path.file_name().unwrap().to_string_lossy(),
            times[2]
        );
    }
}
