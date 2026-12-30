//! timing of the native Rust validators: replays each recording five times (parsing flat arrays and running
//! `validate_lane_flow`, `validate_steady_state`, `validate_belt_routing`, `validate_warmup` and `validate_throughput`)
//! and prints the median per case/file.
//!
//! `cargo run --release -p fbs-validators --example validators_bench -- <recording.bin.gz> ...`

use fbs_validators::format::{
    compare_belt_routing, compare_lane_flow, compare_steady_state, compare_throughput,
    compare_warmup, BlueprintInput, ComparisonStats,
};
use fbs_validators::replay::{parse, RecordedCase};
use fbs_validators::warmup::DEFAULT_LIMIT_SEC;
use fbs_validators::{
    validate_belt_routing, validate_lane_flow, validate_steady_state, validate_throughput,
    validate_warmup,
};
use flate2::read::GzDecoder;
use std::io::Read;
use std::time::Instant;

const RUNS: usize = 5;

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

/// Milliseconds of parsing and of each rule.
#[derive(Default, Clone, Copy)]
struct Times {
    parse: f64,
    lane_flow: f64,
    steady_state: f64,
    belt_routing: f64,
    warmup: f64,
    throughput: f64,
}

impl Times {
    fn add(&mut self, other: Times) {
        self.parse += other.parse;
        self.lane_flow += other.lane_flow;
        self.steady_state += other.steady_state;
        self.belt_routing += other.belt_routing;
        self.warmup += other.warmup;
        self.throughput += other.throughput;
    }
}

fn medians(runs: &[Times]) -> Times {
    let pick = |f: fn(&Times) -> f64| median(runs.iter().map(f).collect());
    Times {
        parse: pick(|t| t.parse),
        lane_flow: pick(|t| t.lane_flow),
        steady_state: pick(|t| t.steady_state),
        belt_routing: pick(|t| t.belt_routing),
        warmup: pick(|t| t.warmup),
        throughput: pick(|t| t.throughput),
    }
}

fn run_case(case: &RecordedCase, stats: &mut ComparisonStats) -> Times {
    let t0 = Instant::now();
    let bp = BlueprintInput::parse(&case.in_ints, &case.in_floats).expect("parse input");
    let parse_ms = t0.elapsed().as_secs_f64() * 1e3;

    let t1 = Instant::now();
    let lf = validate_lane_flow(&bp);
    let lf_ms = t1.elapsed().as_secs_f64() * 1e3;
    stats.merge(compare_lane_flow(&case.lane_flow, &lf).expect("lane_flow parity"));

    let t2 = Instant::now();
    let ss = validate_steady_state(&bp);
    let ss_ms = t2.elapsed().as_secs_f64() * 1e3;
    stats.merge(compare_steady_state(&case.steady_state, &ss).expect("steady_state parity"));

    let t3 = Instant::now();
    let br = validate_belt_routing(&bp);
    let br_ms = t3.elapsed().as_secs_f64() * 1e3;
    stats.merge(compare_belt_routing(&case.belt_routing, &br).expect("belt_routing parity"));

    let t4 = Instant::now();
    let wu = validate_warmup(&bp, DEFAULT_LIMIT_SEC);
    let wu_ms = t4.elapsed().as_secs_f64() * 1e3;
    stats.merge(compare_warmup(&case.warmup, &wu).expect("warmup parity"));

    let t5 = Instant::now();
    let tp = validate_throughput(&bp);
    let tp_ms = t5.elapsed().as_secs_f64() * 1e3;
    stats.merge(compare_throughput(&case.throughput, &tp).expect("throughput parity"));

    Times {
        parse: parse_ms,
        lane_flow: lf_ms,
        steady_state: ss_ms,
        belt_routing: br_ms,
        warmup: wu_ms,
        throughput: tp_ms,
    }
}

fn json(id: &str, cases: usize, t: Times, stats: &ComparisonStats) -> String {
    format!(
        "{{\"id\":\"{id}\",\"cases\":{cases},\"parseMs\":{:.3},\"laneFlowMs\":{:.3},\"steadyStateMs\":{:.3},\"beltRoutingMs\":{:.3},\"warmupMs\":{:.3},\"throughputMs\":{:.3},\"maxExactDiff\":{:.3e},\"maxFixed3Diff\":{:.3e},\"maxFixed4Diff\":{:.3e}}}",
        t.parse,
        t.lane_flow,
        t.steady_state,
        t.belt_routing,
        t.warmup,
        t.throughput,
        stats.max_exact_float_diff,
        stats.max_fixed3_diff,
        stats.max_fixed4_diff
    )
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut filter_names: Vec<String> = Vec::new();
    let mut paths: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--case" && i + 1 < args.len() {
            filter_names.push(args[i + 1].clone());
            i += 2;
        } else {
            paths.push(args[i].clone());
            i += 1;
        }
    }

    for path in paths {
        let mut bytes = Vec::new();
        GzDecoder::new(std::fs::File::open(&path).expect("open recording"))
            .read_to_end(&mut bytes)
            .expect("gunzip recording");
        let cases = parse(&bytes).expect("parse recording");
        let file_name = std::path::Path::new(&path)
            .file_name()
            .map(|n| n.to_string_lossy().replace(".bin.gz", ""))
            .unwrap_or_default();

        if filter_names.is_empty() {
            let mut runs = Vec::with_capacity(RUNS);
            let mut stats = ComparisonStats::default();
            for _ in 0..RUNS {
                let mut sum = Times::default();
                for c in &cases {
                    sum.add(run_case(c, &mut stats));
                }
                runs.push(sum);
            }
            println!("{}", json(&file_name, cases.len(), medians(&runs), &stats));
        } else {
            for c in &cases {
                if !filter_names.contains(&c.name) {
                    continue;
                }
                let mut stats = ComparisonStats::default();
                let runs: Vec<Times> = (0..RUNS).map(|_| run_case(c, &mut stats)).collect();
                println!("{}", json(&c.name, 1, medians(&runs), &stats));
            }
        }
    }
}
