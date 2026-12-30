//! Offline runs of the search with many seeds on several threads.
//!
//! `rows-search --problem <file.json> [--problem …] --options <json> --rows 4-6 --seeds 1-32 [--threads 6]
//! [--minutes 5] [--out <dir>]`
//!
//! A problem file is the text of `encodeRowProblem`. Every pair of rows and seed is one search; the clock is looked at
//! only between searches, so an answer depends on its seed alone. One line of JSON per search goes to the standard
//! output; with `--out` every drawable answer (feasible, no flaws) goes to `<dir>/<problem>-<rows>-<seed>.json`, or the
//! best other one when there is none.

use fbs_rows::json::Json;
use fbs_rows::problem::Problem;
use fbs_rows::search::{run, Answer, Request};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;

struct Job {
    problem: usize,
    rows: u32,
    seed: u32,
}

struct Arguments {
    problems: Vec<PathBuf>,
    options: String,
    rows: (u32, u32),
    seeds: (u32, u32),
    threads: usize,
    minutes: f64,
    out: Option<PathBuf>,
}

fn range(text: &str) -> Result<(u32, u32), String> {
    let (low, high) = text.split_once('-').unwrap_or((text, text));
    let number = |text: &str| text.parse().map_err(|_| format!("bad range {text}"));
    let range = (number(low)?, number(high)?);
    if range.0 > range.1 {
        return Err(format!("bad range {text}"));
    }
    Ok(range)
}

fn arguments() -> Result<Arguments, String> {
    let mut found = Arguments {
        problems: Vec::new(),
        options: "{\"steps\":40000}".into(),
        rows: (0, 0),
        seeds: (1, 1),
        threads: 1,
        minutes: f64::INFINITY,
        out: None,
    };
    let mut words = std::env::args().skip(1);
    while let Some(name) = words.next() {
        let value = words.next().ok_or(format!("{name} needs a value"))?;
        let bad = |_| format!("bad {name} {value}");
        match name.as_str() {
            "--problem" => found.problems.push(value.into()),
            "--options" => found.options = value,
            "--rows" => found.rows = range(&value)?,
            "--seeds" => found.seeds = range(&value)?,
            "--threads" => {
                found.threads = value.parse().map_err(|_| format!("bad {name} {value}"))?
            }
            "--minutes" => found.minutes = value.parse().map_err(bad)?,
            "--out" => found.out = Some(value.into()),
            _ => return Err(format!("unknown argument {name}")),
        }
    }
    if found.problems.is_empty() || found.rows.0 == 0 || found.threads == 0 {
        return Err("--problem, --rows and a positive --threads are required".into());
    }
    Ok(found)
}

/// Order of answers: feasible ones without flaws first, then the smaller area.
fn rank(answer: &Answer) -> (bool, i32, i32) {
    (
        !answer.feasible,
        answer.flaws.unwrap_or(0),
        answer.width * answer.height,
    )
}

fn name_of(path: &Path) -> String {
    path.file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn work() -> Result<(), String> {
    let arguments = arguments()?;
    let problems = arguments
        .problems
        .iter()
        .map(|path| {
            let text =
                std::fs::read_to_string(path).map_err(|error| format!("{path:?}: {error}"))?;
            Problem::from_json(&Json::parse(&text)?).map_err(|error| format!("{path:?}: {error}"))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let mut jobs = Vec::new();
    for seed in arguments.seeds.0..=arguments.seeds.1 {
        for problem in 0..problems.len() {
            for rows in arguments.rows.0..=arguments.rows.1 {
                jobs.push(Job {
                    problem,
                    rows,
                    seed,
                });
            }
        }
    }
    let request = |job: &Job| {
        let Json::Object(mut fields) = Json::parse(&arguments.options)? else {
            return Err("--options must be an object".to_string());
        };
        fields.retain(|(name, _)| !matches!(name.as_str(), "seed" | "minRows" | "maxRows"));
        let mut set =
            |name: &str, value: u32| fields.push((name.into(), Json::Number(value.into())));
        set("seed", job.seed);
        set("minRows", job.rows);
        set("maxRows", job.rows);
        Request::from_json(&Json::Object(fields), &problems[job.problem])
    };
    // Wrong options are reported before the threads start.
    for job in &jobs {
        request(job)?;
    }
    let next = AtomicUsize::new(0);
    let found: Mutex<Vec<(usize, u32, u32, Answer)>> = Mutex::new(Vec::new());
    let started = Instant::now();
    let limit = arguments.minutes * 60.0;
    std::thread::scope(|scope| {
        for _ in 0..arguments.threads.min(jobs.len()) {
            scope.spawn(|| {
                while let Some(job) = jobs.get(next.fetch_add(1, Ordering::Relaxed)) {
                    if started.elapsed().as_secs_f64() > limit {
                        break;
                    }
                    let clock = Instant::now();
                    let answer = run(
                        &problems[job.problem],
                        request(job).expect("checked options"),
                    );
                    let seconds = clock.elapsed().as_secs_f64();
                    println!(
                        "{{\"problem\":\"{}\",\"rows\":{},\"seed\":{},\"seconds\":{seconds:.2},\
                     \"evaluated\":{},\"feasible\":{},\"flaws\":{},\"width\":{},\"height\":{}}}",
                        name_of(&arguments.problems[job.problem]),
                        job.rows,
                        job.seed,
                        answer.evaluated,
                        answer.feasible,
                        answer
                            .flaws
                            .map_or("null".into(), |flaws| flaws.to_string()),
                        answer.width,
                        answer.height
                    );
                    let mut found = found.lock().expect("no thread panicked");
                    found.push((job.problem, job.rows, job.seed, answer));
                }
            });
        }
    });
    eprintln!("wall {:.1} s", started.elapsed().as_secs_f64());
    if let Some(out) = &arguments.out {
        std::fs::create_dir_all(out).map_err(|error| error.to_string())?;
        let found = found.into_inner().expect("no thread panicked");
        for (index, path) in arguments.problems.iter().enumerate() {
            let own = || found.iter().filter(|(problem, ..)| *problem == index);
            let mut chosen: Vec<_> = own()
                .filter(|(.., answer)| answer.flaws == Some(0))
                .collect();
            if chosen.is_empty() {
                chosen.extend(
                    own().min_by_key(|(_, rows, seed, answer)| (rank(answer), *rows, *seed)),
                );
            }
            for (_, rows, seed, answer) in chosen {
                let file = out.join(format!("{}-{rows}-{seed}.json", name_of(path)));
                std::fs::write(&file, &answer.json)
                    .map_err(|error| format!("{file:?}: {error}"))?;
            }
        }
    }
    Ok(())
}

fn main() {
    if let Err(error) = work() {
        eprintln!("rows-search: {error}");
        std::process::exit(2);
    }
}
