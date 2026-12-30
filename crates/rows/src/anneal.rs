//! Joint annealing of the placement and the paths (`searchJoint` of `packages/engine/src/rows/search/joint.ts`).

use crate::draft::Drafter;
use crate::joint::{JointRouter, Point, Selection, ABSENT_TRACKS};
use crate::moves::{Moves, State};
use crate::plain::{ln, root, Random};
use crate::problem::Problem;

/// Price of a flaw of the drawing, tiles, and the start temperature of the polishing.
const DEFECT_COST: f64 = 80.0;
const POLISH_HEAT: f64 = 40.0;
/// Start temperature of a repairing round, share of the cost, and how much dearer every flaw gets with each round.
const REPAIR_HEAT: f64 = 0.2;
const REPAIR_PRICE: f64 = 1.5;
/// Share of placement moves that change empty columns in front of a machine.
const GAP_MOVES: f64 = 0.2;
/// Share of moves that change a path and not the placement.
const PATH_MOVES: f64 = 0.8;
/// Share of placement moves that shift, add or remove a row of beacons.
const BAND_MOVES: f64 = 0.08;

#[derive(Clone, Debug, PartialEq)]
pub struct Options {
    /// Moves per number of rows by groups; a third more by single machines.
    pub steps: u32,
    pub min_rows: usize,
    pub max_rows: usize,
    /// First order of rows of machines (`M`) and of beacons (`B`); replaces the numbers of rows.
    pub pattern: Option<String>,
    pub seed: u32,
    /// Most equal machines in a row that move as one.
    pub group: usize,
    pub dropped: i32,
    pub passing: f64,
    /// Price of a flaw of a path, tracks.
    pub flaw: i32,
    /// Width of the stack the workshop goes to; 0 — the area of the workshop itself.
    pub span: i32,
    /// Most rounds of the repairing of an unsolvable layout, a third of `steps` each; 0 — no repairing.
    pub repair: u32,
    /// Moves of the polishing that counts flaws of the real drawing; 0 — no polishing.
    pub polish: u32,
    /// Most empty columns a move leaves in front of a machine.
    pub gap: usize,
    /// Start temperature of a new annealing of a given layout, share of its cost; 0 — only the polishing.
    pub heat: f64,
}

/// Best layout found, without its segments: they follow from the placement and the selection.
#[derive(Clone, Debug, Default)]
pub struct Found {
    pub state: State,
    pub selection: Selection,
    pub feasible: bool,
    pub cost: f64,
    /// Flaws of the drawing; `None` when it was not checked.
    pub flaws: Option<i32>,
}

impl Found {
    fn better(&self, other: &Found) -> bool {
        better((self.feasible, self.cost), (other.feasible, other.cost))
    }
}

fn better(a: (bool, f64), b: (bool, f64)) -> bool {
    if a.0 != b.0 {
        a.0
    } else {
        a.1 < b.1 - 1e-9
    }
}

pub struct Annealer<'a> {
    pub router: JointRouter<'a>,
    problem: &'a Problem,
    moves: Moves<'a>,
    random: Random,
    drafter: Drafter,
    gap: usize,
    /// Current point and the neighbour with another placement.
    current: Point,
    trial: Point,
    state: State,
    trial_state: State,
    /// Old row of machines -> its new number after a move of the rows of beacons.
    moved: Vec<Option<usize>>,
    /// Layouts evaluated.
    pub evaluated: u64,
}

impl<'a> Annealer<'a> {
    pub fn new(problem: &'a Problem, options: &Options) -> Annealer<'a> {
        let mut router = JointRouter::new(problem, options.dropped, options.passing, options.flaw);
        router.channels.span = options.span;
        Annealer {
            router,
            problem,
            moves: Moves::new(problem),
            random: Random::new(options.seed),
            drafter: Drafter::default(),
            gap: options.gap,
            current: Point::new(problem),
            trial: Point::new(problem),
            state: State::default(),
            trial_state: State::default(),
            moved: Vec::new(),
            evaluated: 0,
        }
    }

    fn mutate(&mut self) {
        self.trial_state.clone_from(&self.state);
        if self.random.draw() >= GAP_MOVES {
            self.moves.apply(&mut self.trial_state, &mut self.random);
            return;
        }
        let gaps = &mut self.trial_state.order.gaps;
        let unit = self.random.pick(gaps.len());
        gaps[unit] = if self.random.draw() < 0.5 {
            0
        } else {
            1 + self.random.pick(self.gap) as i32
        };
    }

    /// Makes the found layout the current point; without a selection every net takes its shortest path.
    fn enter(&mut self, state: &State, selection: Option<&Selection>) {
        self.state.clone_from(state);
        state.expand(&mut self.current.place.placement);
        self.current.place.update(self.problem);
        match selection {
            Some(selection) => self.current.selection.clone_from(selection),
            None => self.router.initial(&mut self.current),
        }
        self.router.resolve(&mut self.current);
        self.router.evaluate(&mut self.current, f64::INFINITY);
    }

    fn save(&self, found: &mut Found, flaws: Option<i32>) {
        found.state.clone_from(&self.state);
        found.selection.clone_from(&self.current.selection);
        found.feasible = self.current.assembly.feasible;
        found.cost = self.current.assembly.cost;
        found.flaws = flaws;
    }

    /// Prepares the neighbour with another placement; `false`: a row became empty.
    fn step_placement(&mut self) -> bool {
        let mut renumbered = None;
        if self.state.order.beacon_rows.is_some() && self.random.draw() < BAND_MOVES {
            self.trial_state.clone_from(&self.state);
            if !self
                .trial_state
                .move_bands(&mut self.random, &mut self.moved)
            {
                return false;
            }
            renumbered = Some(self.current.selection.renumber(
                self.problem,
                &self.current.place.geometry,
                &self.moved,
                self.trial_state.order.rows.len(),
            ));
        } else {
            self.mutate();
        }
        if self.trial_state.has_empty_row() {
            return false;
        }
        self.trial_state.expand(&mut self.trial.place.placement);
        self.trial.place.update(self.problem);
        let selection = renumbered.as_ref().unwrap_or(&self.current.selection);
        self.router
            .carry(selection, &mut self.trial, &mut self.random);
        true
    }

    fn take_placement(&mut self) {
        std::mem::swap(&mut self.current, &mut self.trial);
        std::mem::swap(&mut self.state, &mut self.trial_state);
    }

    /// Annealing from the current point; returns the best layout met.
    fn anneal(&mut self, steps: u32, heat: f64) -> Found {
        let mut local = Found::default();
        self.save(&mut local, None);
        let mut hot = heat * self.current.assembly.cost;
        let cooling = root(0.004, f64::from(steps));
        for _ in 0..steps {
            let now = hot;
            hot *= cooling;
            let taken = if self.random.draw() < PATH_MOVES {
                let Some(varied) = self.router.vary(&self.current, &mut self.random) else {
                    continue;
                };
                let limit = self.limit(now, 0.0);
                self.evaluated += 1;
                let taken = self.router.evaluate_varied(&self.current, varied, limit);
                if taken {
                    self.router.accept(&mut self.current, varied);
                }
                taken
            } else {
                if !self.step_placement() {
                    continue;
                }
                let limit = self.limit(now, 0.0);
                self.evaluated += 1;
                let taken = self.router.evaluate(&mut self.trial, limit);
                if taken {
                    self.take_placement();
                }
                taken
            };
            let assembly = &self.current.assembly;
            if taken
                && better(
                    (assembly.feasible, assembly.cost),
                    (local.feasible, local.cost),
                )
            {
                self.save(&mut local, None);
            }
        }
        local
    }

    /// The acceptance bound is known before the evaluation, so a hopeless layout is dropped at its first channels.
    fn limit(&mut self, hot: f64, extra: f64) -> f64 {
        self.current.assembly.cost + extra - hot * ln(self.random.draw())
    }

    /// A feasible layout is not a drawing yet: poles may lack a free tile near some arms. A short annealing around it
    /// counts flaws of the drawing in the price and looks for the smallest area without them.
    fn polish(&mut self, steps: u32) -> Found {
        let mut flaws = self.current_flaws();
        let mut local = Found::default();
        self.save(&mut local, Some(flaws));
        let mut hot = POLISH_HEAT;
        let cooling = root(0.02, f64::from(steps));
        for _ in 0..steps {
            let now = hot;
            hot *= cooling;
            let price = DEFECT_COST * f64::from(flaws);
            let next = if self.random.draw() < PATH_MOVES {
                let varied = self.router.vary(&self.current, &mut self.random);
                let limit = self.limit(now, price);
                self.evaluated += 1;
                // Without a move the layout stays as it is.
                let Some(varied) = varied else { continue };
                if !self.router.evaluate_varied(&self.current, varied, limit)
                    || !self.router.trial.feasible
                {
                    continue;
                }
                let next = self.drafter.defects(
                    self.problem,
                    &self.current.place.placement,
                    &self.current.place.geometry,
                    &self.router.varied_layout(&self.current),
                    &self.router.trial,
                );
                if self.router.trial.cost + DEFECT_COST * f64::from(next) > limit {
                    continue;
                }
                self.router.accept(&mut self.current, varied);
                next
            } else {
                if !self.step_placement() {
                    continue;
                }
                let limit = self.limit(now, price);
                self.evaluated += 1;
                if !self.router.evaluate(&mut self.trial, limit) || !self.trial.assembly.feasible {
                    continue;
                }
                let next = self.drafter.defects(
                    self.problem,
                    &self.trial.place.placement,
                    &self.trial.place.geometry,
                    self.trial.layout(),
                    &self.trial.assembly,
                );
                if self.trial.assembly.cost + DEFECT_COST * f64::from(next) > limit {
                    continue;
                }
                self.take_placement();
                next
            };
            flaws = next;
            let known = local.flaws.unwrap_or(0);
            if flaws < known || (flaws == known && self.current.assembly.cost < local.cost - 1e-9) {
                self.save(&mut local, Some(flaws));
            }
        }
        local
    }

    fn current_flaws(&mut self) -> i32 {
        self.drafter.defects(
            self.problem,
            &self.current.place.placement,
            &self.current.place.geometry,
            self.current.layout(),
            &self.current.assembly,
        )
    }

    /// The same layout with units that move one by one.
    fn single(&self, found: &Found) -> State {
        let mut placement = Default::default();
        found.state.expand(&mut placement);
        State::single(&placement)
    }

    /// A failed search mostly ends one segment short of a tight layout, and at a fixed price it is stuck there: a bit of
    /// height pays for the fine. Each round heats the layout again and makes every flaw dearer, until there is none.
    fn repair(&mut self, mut found: Found, options: &Options) -> Found {
        let mut times = 1.0;
        for _ in 0..options.repair {
            if found.feasible {
                break;
            }
            times *= REPAIR_PRICE;
            let price = |tracks: i32| (f64::from(tracks) * times) as i32;
            self.router.set_prices(
                price(options.dropped),
                price(options.flaw),
                price(ABSENT_TRACKS),
            );
            let state = self.single(&found);
            self.enter(&state, Some(&found.selection));
            found = self.anneal(options.steps.div_ceil(3), REPAIR_HEAT);
        }
        self.router
            .set_prices(options.dropped, options.flaw, ABSENT_TRACKS);
        if !found.feasible {
            // The cost is compared with other numbers of rows, so it takes the usual prices again.
            let state = found.state.clone();
            self.enter(&state, Some(&found.selection));
            self.save(&mut found, None);
        }
        found
    }

    /// Whole search over the numbers of rows, or only the polishing of a given layout.
    pub fn search(&mut self, options: &Options, from: Option<(State, Selection)>) -> Found {
        if let Some((state, selection)) = from {
            self.enter(&state, Some(&selection));
            let mut found = Found::default();
            self.save(&mut found, None);
            if options.heat > 0.0 {
                // The last layout goes on, not the best one: that would mostly be the given layout again.
                self.anneal(options.steps, options.heat);
                self.save(&mut found, None);
                found = self.repair(found, options);
                self.enter(&found.state.clone(), Some(&found.selection));
            }
            if options.polish > 0 && found.feasible {
                found = self.polish(options.polish);
            }
            return found;
        }
        let mut best: Option<Found> = None;
        let last = if options.pattern.is_some() {
            options.min_rows
        } else {
            options.max_rows
        };
        for rows in options.min_rows..=last {
            let start = match &options.pattern {
                Some(pattern) => State::patterned(self.problem, pattern, options.group),
                None => State::start(self.problem, rows, options.group),
            };
            let grouped = start.groups.len() < self.problem.units.len();
            self.enter(&start, None);
            let mut found = self.anneal(options.steps, 0.1);
            if grouped {
                let state = self.single(&found);
                self.enter(&state, Some(&found.selection));
                let tuned = self.anneal(options.steps.div_ceil(3), 0.02);
                if tuned.better(&found) {
                    found = tuned;
                }
            }
            if options.repair > 0 {
                found = self.repair(found, options);
            }
            if options.polish > 0 && found.feasible {
                let state = self.single(&found);
                self.enter(&state, Some(&found.selection));
                found = self.polish(options.polish);
            }
            if best.as_ref().is_none_or(|best| found.better(best)) {
                best = Some(found);
            }
        }
        best.expect("at least one number of rows")
    }
}
