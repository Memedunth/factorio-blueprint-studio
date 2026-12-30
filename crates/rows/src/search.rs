//! Interface of the search: problem and options as JSON texts in, the best layout as a JSON text out. No clock and no
//! threads: the same texts give the same answer in the native build and in WebAssembly.
//!
//! Options: `mode` (`joint` — paths are a part of the state, `greedy`), `steps`, `minRows`, `maxRows`, `seed`,
//! `group` (4), `dropped` (8), `flaw` (5), `passing` (3), `span` (width of the stack the workshop goes to, 0 — none), `repair` (most rounds of the repairing, 0 — none), `polish` (moves of the polishing, 0 — none), `gap` (most empty
//! columns a move leaves in front of a machine, 2) and `from`
//! `pattern` (order of rows of machines `M` and of beacons `B`, replaces the numbers of rows),
//! (`{placement, selection}`: only the polishing of this layout, or with `heat` above 0 — start temperature as a share
//! of the cost — a new annealing around it first). `placement` and `selection` have the form of
//! `StoredPlacement` (`placement`, `joint`), so an answer can be stored as it is.

use crate::anneal::{Annealer, Options};
use crate::draft::Drafter;
use crate::geometry::{Geometry, Placement};
use crate::greedy::{choice_text, GreedySearch};
use crate::joint::{JointRouter, Point, Selection, DROPPED_TRACKS, FLAW_TRACKS};
use crate::json::{write_ints, Json};
use crate::moves::State;
use crate::paths::PASSING_SHARE;
use crate::problem::Problem;
use crate::route::Assembly;
use std::fmt::Write;

/// The price of a flaw grows with every round of the repairing, so their number is limited.
const MAX_REPAIR: i32 = 20;

/// Evaluated layout: what the parity tests compare.
pub struct Evaluated {
    pub geometry: Geometry,
    pub assembly: Assembly,
    /// Flaws of the drawing of a feasible layout.
    pub flaws: Option<i32>,
}

/// One layout by its placement and selection, as `JointRouter.evaluate`.
pub fn evaluate(
    problem: &Problem,
    router: &mut JointRouter,
    drafter: &mut Drafter,
    placement: Placement,
    selection: Selection,
) -> Evaluated {
    let mut point = Point::new(problem);
    point.place.placement = placement;
    point.place.update(problem);
    point.selection = selection;
    router.resolve(&mut point);
    router.evaluate(&mut point, f64::INFINITY);
    let flaws = point.assembly.feasible.then(|| {
        drafter.defects(
            problem,
            &point.place.placement,
            &point.place.geometry,
            point.layout(),
            &point.assembly,
        )
    });
    Evaluated {
        geometry: point.place.geometry,
        assembly: point.assembly,
        flaws,
    }
}

pub struct Request {
    pub options: Options,
    pub greedy: bool,
    pub from: Option<(Placement, Selection)>,
}

impl Request {
    pub fn from_json(json: &Json, problem: &Problem) -> Result<Request, String> {
        let whole = |name: &str, least: i32, fallback: Option<i32>| -> Result<i32, String> {
            let value = match (json.get(name), fallback) {
                (None, Some(fallback)) => fallback,
                _ => json.int(name)?,
            };
            if value < least {
                return Err(format!("{name} must be at least {least}, got {value}"));
            }
            Ok(value)
        };
        let from = json
            .get("from")
            .map(|from| -> Result<_, String> {
                Ok((
                    Placement::from_json(from.field("placement")?, problem)?,
                    Selection::from_json(from.field("selection")?, problem)?,
                ))
            })
            .transpose()?;
        let greedy = match json.get("mode") {
            None => false,
            Some(Json::Text(mode)) if mode == "joint" => false,
            Some(Json::Text(mode)) if mode == "greedy" => true,
            Some(other) => return Err(format!("unknown mode {other:?}")),
        };
        let min_rows = whole("minRows", 1, None)? as usize;
        let max_rows = whole("maxRows", 1, None)? as usize;
        if max_rows < min_rows || max_rows > 64 {
            return Err(format!("rows from {min_rows} to {max_rows}"));
        }
        let pattern = match json.get("pattern") {
            None => None,
            Some(Json::Text(text))
                if problem.beacon_rows.is_some()
                    && text.len() <= 64
                    && text.contains('M')
                    && text.bytes().all(|kind| kind == b'M' || kind == b'B') =>
            {
                Some(text.clone())
            }
            Some(other) => return Err(format!("row pattern {other:?}")),
        };
        let heat = json.get("heat").map_or(Ok(0.0), Json::as_number)?;
        if !(0.0..=1.0).contains(&heat) || (heat > 0.0 && from.is_none()) {
            return Err(format!(
                "heat {heat} needs a layout to start from and at most 1"
            ));
        }
        let repair = whole("repair", 0, Some(0))?;
        if repair > MAX_REPAIR {
            return Err(format!("repair must be at most {MAX_REPAIR}, got {repair}"));
        }
        let seed = json.number("seed")?;
        if seed.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&seed) {
            return Err(format!("seed {seed} is not a 32-bit unsigned integer"));
        }
        if greedy && pattern.is_some() {
            return Err("the greedy search does not take a pattern".into());
        }
        if greedy && from.is_some() {
            return Err("the greedy search does not start from a layout".into());
        }
        Ok(Request {
            options: Options {
                steps: whole("steps", 1, None)? as u32,
                min_rows,
                max_rows,
                pattern,
                seed: seed as u32,
                group: whole("group", 1, Some(4))? as usize,
                dropped: whole("dropped", 1, Some(DROPPED_TRACKS))?,
                flaw: whole("flaw", 1, Some(FLAW_TRACKS))?,
                passing: json
                    .get("passing")
                    .map_or(Ok(PASSING_SHARE), Json::as_number)?,
                span: whole("span", 0, Some(0))?,
                repair: repair as u32,
                polish: whole("polish", 0, Some(0))? as u32,
                gap: whole("gap", 1, Some(2))? as usize,
                heat,
            },
            greedy,
            from,
        })
    }
}

/// Counters of a search: layouts evaluated, channel problems solved and stopped by the node limit. Only the first one
/// equals the TypeScript count: the memory of the channels is kept longer here.
struct Counters {
    evaluated: u64,
    solved: u64,
    abandoned: u64,
}

fn write_layout(out: &mut String, placement: &Placement, assembly: &Assembly, counters: &Counters) {
    let tracks = assembly.channels.iter().map(|channel| channel.tracks);
    let _ = write!(
        out,
        "\"feasible\":{},\"cost\":{},\"width\":{},\"height\":{},\"length\":{},\"tracks\":",
        assembly.feasible, assembly.cost, assembly.width, assembly.height, assembly.length
    );
    write_ints(out, tracks);
    out.push_str(",\"blocked\":");
    write_ints(out, &assembly.blocked);
    let _ = write!(
        out,
        ",\"counters\":{{\"evaluated\":{},\"solved\":{},\"abandoned\":{}}},\"placement\":",
        counters.evaluated, counters.solved, counters.abandoned
    );
    placement.write_json(out);
}

/// Answer of one search and the numbers a caller sorts seeds by.
pub struct Answer {
    pub json: String,
    pub feasible: bool,
    pub flaws: Option<i32>,
    pub width: i32,
    pub height: i32,
    pub evaluated: u64,
}

pub fn run(problem: &Problem, request: Request) -> Answer {
    let options = &request.options;
    let mut out = String::from("{");
    if request.greedy {
        let mut search = GreedySearch::new(problem, options);
        let found = search.search(options);
        let counters = Counters {
            evaluated: search.evaluated,
            solved: search.router.channels.solved,
            abandoned: search.router.channels.abandoned,
        };
        let assembly = &found.routing.assembly;
        write_layout(&mut out, &found.placement, assembly, &counters);
        out.push_str(",\"choices\":{");
        let mut first = true;
        for (net, choice) in found.routing.choices.iter().enumerate() {
            let Some(choice) = choice else { continue };
            let text = choice_text(problem, net, choice);
            let _ = write!(out, "{}\"{net}\":\"{text}\"", if first { "" } else { "," });
            first = false;
        }
        out.push('}');
        let flaws = assembly.feasible.then(|| {
            Drafter::default().defects(
                problem,
                &found.placement,
                &found.routing.geometry,
                &found.routing.nets,
                assembly,
            )
        });
        return finish(out, flaws, assembly, counters.evaluated);
    }
    let mut annealer = Annealer::new(problem, options);
    let from = request
        .from
        .map(|(placement, selection)| (State::single(&placement), selection));
    let found = annealer.search(options, from);
    let counters = Counters {
        evaluated: annealer.evaluated,
        solved: annealer.router.channels.solved,
        abandoned: annealer.router.channels.abandoned,
    };
    let mut placement = Placement::default();
    found.state.expand(&mut placement);
    let mut drafter = Drafter::default();
    let selection = found.selection.clone();
    let evaluated = evaluate(
        problem,
        &mut annealer.router,
        &mut drafter,
        placement.clone(),
        selection,
    );
    write_layout(&mut out, &placement, &evaluated.assembly, &counters);
    out.push_str(",\"selection\":");
    found.selection.write_json(&mut out);
    finish(
        out,
        evaluated.flaws,
        &evaluated.assembly,
        counters.evaluated,
    )
}

fn finish(mut out: String, flaws: Option<i32>, assembly: &Assembly, evaluated: u64) -> Answer {
    if let Some(flaws) = flaws {
        let _ = write!(out, ",\"flaws\":{flaws}");
    }
    out.push('}');
    Answer {
        json: out,
        feasible: assembly.feasible,
        flaws,
        width: assembly.width,
        height: assembly.height,
        evaluated,
    }
}

/// The whole search: two JSON texts in, one out.
pub fn search(problem: &str, options: &str) -> Result<String, String> {
    let problem = Problem::from_json(&Json::parse(problem)?)?;
    let request = Request::from_json(&Json::parse(options)?, &problem)?;
    Ok(run(&problem, request).json)
}
