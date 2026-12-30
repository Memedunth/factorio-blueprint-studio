//! Greedy router (`RowRouter.route`) and the placement annealing over it (`searchPlacement` of
//! `packages/engine/src/rows/search/place.ts`): paths follow from the placement, which is enough for small workshops.

use crate::anneal::Options;
use crate::geometry::{Geometry, Placement};
use crate::moves::{Moves, State};
use crate::paths::{PathCache, Route, KEEP_PATHS};
use crate::plain::{exp, root, Random};
use crate::problem::Problem;
use crate::route::{belt_net, fluid_net, Assembly, Channels, Columns, FluidScratch, Routed};
use std::fmt::Write;
use std::rc::Rc;

/// Price of a segment without a place and of a net without a path, tracks.
const DROPPED_TRACKS: i32 = 7;
const ABSENT_TRACKS: i32 = 14;
const REPAIR_PASSES: usize = 1;
const PIPE_OPTIONS: usize = 4;
/// Share of moves whose nets start with the paths of the current placement.
const KEEP_CHOICES: f64 = 0.8;

/// Chosen path without its columns (`RoutedNet.choice`): for a belt, `4 * channel + 2 * top + bottom` with the sign of
/// the direction in the lowest bit; for a pipe, its entrance.
pub type Choice = Vec<i32>;

fn choice_of(route: &Route) -> Choice {
    route
        .visits
        .iter()
        .map(|visit| {
            let pins = &route.pins[visit.pins()];
            let side = |top: bool| i32::from(pins.iter().any(|pin| pin.1 == top));
            8 * visit.channel + 4 * side(true) + 2 * side(false) + i32::from(visit.dir == 1)
        })
        .collect()
}

/// The text of a choice as TypeScript writes it: `0Et|1Wb`.
pub fn choice_text(problem: &Problem, net: usize, choice: &Choice) -> String {
    let mut out = String::new();
    for (index, &word) in choice.iter().enumerate() {
        if problem.nets[net].fluid {
            let _ = write!(out, "{word}");
            continue;
        }
        let _ = write!(
            out,
            "{}{}{}{}{}",
            if index > 0 { "|" } else { "" },
            word >> 3,
            if word & 1 == 1 { 'E' } else { 'W' },
            if word & 4 != 0 { "t" } else { "" },
            if word & 2 != 0 { "b" } else { "" }
        );
    }
    out
}

type Nets = Vec<Option<Routed>>;

/// Routed placement.
#[derive(Clone, Debug, Default)]
pub struct Routing {
    pub geometry: Geometry,
    pub nets: Nets,
    pub choices: Vec<Option<Choice>>,
    pub assembly: Assembly,
    /// Cost before the repair of paths.
    pub draft: f64,
}

/// Belts over every column of a channel: all, with arms above, with arms below.
struct Density {
    width: usize,
    lines: Vec<[i32; 3]>,
    peak: Vec<i32>,
}

impl Density {
    fn load(&mut self, routed: &Routed, sign: i32) {
        for seg in &routed.segs {
            let ports = routed.ports_of(seg);
            let top = i32::from(ports.iter().any(|port| port.1));
            let bottom = i32::from(ports.iter().any(|port| !port.1));
            let line = seg.channel as usize * self.width;
            for column in &mut self.lines[line + seg.a as usize..=line + seg.b as usize] {
                column[0] += sign;
                column[1] += sign * top;
                column[2] += sign * bottom;
            }
        }
    }

    fn estimate(&self, channel: usize) -> i32 {
        let mut best = 0;
        let mut excess = 0;
        for [all, top, bottom] in &self.lines[channel * self.width..(channel + 1) * self.width] {
            best = best.max(*all);
            excess += i32::from(*top > 2) + i32::from(*bottom > 2);
        }
        best + excess
    }
}

fn channels_of(routed: &Routed) -> Vec<usize> {
    let mut channels: Vec<usize> = Vec::new();
    for seg in &routed.segs {
        if !channels.contains(&(seg.channel as usize)) {
            channels.push(seg.channel as usize);
        }
    }
    channels
}

pub struct RowRouter<'a> {
    problem: &'a Problem,
    pub channels: Channels,
    paths: PathCache,
    columns: Columns,
    fluid: FluidScratch,
    /// Nets with ports, those with more ports first.
    order: Vec<usize>,
}

impl<'a> RowRouter<'a> {
    pub fn new(problem: &'a Problem) -> RowRouter<'a> {
        let weight = |net: usize| {
            problem.solids[net].len()
                + problem.fluids[net].len()
                + if problem.nets[net].fluid { 100 } else { 0 }
        };
        let mut order: Vec<usize> = (0..problem.nets.len())
            .filter(|&net| weight(net) % 100 != 0)
            .collect();
        order.sort_by_key(|&net| (usize::MAX - weight(net), net));
        RowRouter {
            problem,
            channels: Channels::new(problem, DROPPED_TRACKS, ABSENT_TRACKS),
            paths: PathCache::default(),
            columns: Columns::default(),
            fluid: FluidScratch::default(),
            order,
        }
    }

    fn options(&self, net: usize, paths: &[Rc<Vec<Route>>]) -> usize {
        if self.problem.nets[net].fluid {
            PIPE_OPTIONS
        } else {
            paths[net].len()
        }
    }

    /// Net along its option; the columns of its crossings are taken.
    fn draw(
        &mut self,
        net: usize,
        option: usize,
        paths: &[Rc<Vec<Route>>],
        geometry: &Geometry,
        placement: &Placement,
    ) -> Option<Routed> {
        let mut routed = Routed::default();
        let drawn = if self.problem.nets[net].fluid {
            fluid_net(
                self.problem,
                net,
                option as i32,
                &[],
                &placement.flipped,
                geometry,
                &mut self.columns,
                &mut self.fluid,
                &mut routed,
            )
        } else {
            belt_net(
                self.problem,
                net,
                &paths[net][option],
                geometry,
                &mut self.columns,
                &mut routed,
            )
        };
        drawn.then_some(routed)
    }

    fn release(&mut self, net: usize, routed: &Routed) {
        for (row, x) in routed.crossings() {
            self.columns.release(row, x, self.problem.nets[net].fluid);
        }
    }

    fn claim(&mut self, net: usize, routed: &Routed) {
        for (row, x) in routed.crossings() {
            self.columns.take(row, x, self.problem.nets[net].fluid);
        }
    }

    fn assemble(&mut self, geometry: &Geometry, placement: &Placement, nets: &Nets) -> Assembly {
        let missing = self
            .order
            .iter()
            .filter(|&&net| nets[net].is_none())
            .count() as i32;
        let mut assembly = Assembly::default();
        self.channels.assemble(
            self.problem,
            geometry,
            &placement.flipped,
            nets,
            missing,
            0,
            f64::INFINITY,
            &mut assembly,
        );
        assembly
    }

    /// Routes all nets: the shortest path with regard to the density of channels, then the exact channels. A layout
    /// whose draft costs more than `limit` is returned without repair.
    pub fn route(
        &mut self,
        placement: &Placement,
        refine: usize,
        limit: f64,
        hints: Option<&[Option<Choice>]>,
    ) -> Routing {
        self.channels.prepare();
        let problem = self.problem;
        let mut geometry = Geometry::default();
        geometry.place(problem, placement);
        self.columns.reset(&geometry);
        let rows = placement.rows.len();
        let width = geometry.width as usize;
        let mut density = Density {
            width,
            lines: vec![[0; 3]; (rows + 1) * width],
            peak: vec![0; rows + 1],
        };
        let paths: Vec<Rc<Vec<Route>>> = (0..problem.nets.len())
            .map(|net| {
                if problem.nets[net].fluid {
                    Rc::default()
                } else {
                    self.paths.paths(problem, net, &geometry)
                }
            })
            .collect();
        let mut nets: Nets = vec![None; problem.nets.len()];
        let mut choices: Vec<Option<Choice>> = vec![None; problem.nets.len()];
        let order = self.order.clone();
        for &net in &order {
            let options = self.options(net, &paths);
            let hinted = hints
                .and_then(|hints| hints[net].as_ref())
                .and_then(|hint| {
                    let option = if problem.nets[net].fluid {
                        hint[0] as usize
                    } else {
                        paths[net]
                            .iter()
                            .position(|route| choice_of(route) == *hint)?
                    };
                    let routed = self.draw(net, option, &paths, &geometry, placement)?;
                    self.release(net, &routed);
                    Some((option, routed))
                });
            let chosen = hinted.or_else(|| {
                let mut best: Option<(i32, usize, Routed)> = None;
                for option in 0..options {
                    let Some(routed) = self.draw(net, option, &paths, &geometry, placement) else {
                        continue;
                    };
                    density.load(&routed, 1);
                    let growth: i32 = channels_of(&routed)
                        .into_iter()
                        .map(|channel| (density.estimate(channel) - density.peak[channel]).max(0))
                        .sum();
                    density.load(&routed, -1);
                    self.release(net, &routed);
                    let length: i32 = routed.segs.iter().map(|seg| seg.b - seg.a + 1).sum();
                    let score = growth * geometry.width + length;
                    if best.as_ref().is_none_or(|best| score < best.0) {
                        best = Some((score, option, routed));
                    }
                }
                best.map(|(_, option, routed)| (option, routed))
            });
            let Some((option, routed)) = chosen else {
                continue;
            };
            self.claim(net, &routed);
            density.load(&routed, 1);
            for channel in channels_of(&routed) {
                density.peak[channel] = density.peak[channel].max(density.estimate(channel));
            }
            choices[net] = Some(self.choice(net, option, &paths));
            nets[net] = Some(routed);
        }
        let mut assembly = self.assemble(&geometry, placement, &nets);
        let draft = assembly.cost;
        if draft <= limit {
            // The greedy choice does not see the exact problem: nets of unsolvable channels try other paths, and with
            // `refine` all nets do.
            for pass in 0..refine.max(REPAIR_PASSES) {
                if pass >= refine && assembly.feasible {
                    break;
                }
                let mut improved = false;
                for &net in &order {
                    let stuck = |routed: &Routed| {
                        let mut channels = routed.segs.iter().map(|seg| seg.channel as usize);
                        channels.any(|channel| assembly.blocked.contains(&channel))
                    };
                    if pass >= refine && nets[net].as_ref().is_some_and(|routed| !stuck(routed)) {
                        continue;
                    }
                    let most = if refine > 0 { KEEP_PATHS } else { 5 };
                    for option in 0..self.options(net, &paths).min(most) {
                        let old = nets[net].take();
                        if let Some(old) = &old {
                            self.release(net, old);
                        }
                        nets[net] = self.draw(net, option, &paths, &geometry, placement);
                        if nets[net].is_some() {
                            let next = self.assemble(&geometry, placement, &nets);
                            if next.cost < assembly.cost - 1e-9 {
                                assembly = next;
                                choices[net] = Some(self.choice(net, option, &paths));
                                improved = true;
                                continue;
                            }
                        }
                        if let Some(routed) = nets[net].take() {
                            self.release(net, &routed);
                        }
                        if let Some(old) = &old {
                            self.claim(net, old);
                        }
                        nets[net] = old;
                    }
                }
                if !improved {
                    break;
                }
            }
        }
        Routing {
            geometry,
            nets,
            choices,
            assembly,
            draft,
        }
    }

    fn choice(&self, net: usize, option: usize, paths: &[Rc<Vec<Route>>]) -> Choice {
        if self.problem.nets[net].fluid {
            vec![option as i32]
        } else {
            choice_of(&paths[net][option])
        }
    }
}

/// Result of the greedy search.
pub struct Placed {
    pub placement: Placement,
    pub routing: Routing,
}

pub struct GreedySearch<'a> {
    pub router: RowRouter<'a>,
    problem: &'a Problem,
    moves: Moves<'a>,
    random: Random,
    pub evaluated: u64,
}

impl<'a> GreedySearch<'a> {
    pub fn new(problem: &'a Problem, options: &Options) -> GreedySearch<'a> {
        GreedySearch {
            router: RowRouter::new(problem),
            problem,
            moves: Moves::new(problem),
            random: Random::new(options.seed),
            evaluated: 0,
        }
    }

    fn better(a: &Routing, b: &Routing) -> bool {
        if a.assembly.feasible != b.assembly.feasible {
            a.assembly.feasible
        } else {
            a.assembly.cost < b.assembly.cost - 1e-9
        }
    }

    fn anneal(&mut self, start: State, steps: u32, heat: f64) -> (State, Routing) {
        let mut placement = Placement::default();
        start.expand(&mut placement);
        let mut current = start;
        let mut routing = self.router.route(&placement, 0, f64::INFINITY, None);
        let mut local = (current.clone(), routing.clone());
        let mut hot = heat * routing.assembly.cost;
        let cooling = root(0.004, f64::from(steps));
        for _ in 0..steps {
            let now = hot;
            hot *= cooling;
            let mut next = current.clone();
            self.moves.apply(&mut next, &mut self.random);
            if next.has_empty_row() {
                continue;
            }
            // Now and then paths are chosen anew: otherwise the search would stay within the old choice.
            let hints = (self.random.draw() < KEEP_CHOICES).then_some(&routing.choices[..]);
            next.expand(&mut placement);
            let cost = routing.assembly.cost;
            let limit = routing.draft.max(cost) + 2.0 * now;
            let trial = self.router.route(&placement, 0, limit, hints);
            self.evaluated += 1;
            let worse = trial.assembly.cost;
            if worse > cost && self.random.draw() >= exp((cost - worse) / now) {
                continue;
            }
            current = next;
            routing = trial;
            if Self::better(&routing, &local.1) {
                local = (current.clone(), routing.clone());
            }
        }
        local.0.expand(&mut placement);
        let refined = self.router.route(&placement, 3, f64::INFINITY, None);
        if Self::better(&refined, &local.1) {
            local.1 = refined;
        }
        local
    }

    pub fn search(&mut self, options: &Options) -> Placed {
        let mut best: Option<(State, Routing)> = None;
        for rows in options.min_rows..=options.max_rows {
            let start = State::start(self.problem, rows, options.group);
            let grouped = start.groups.len() < self.problem.units.len();
            let mut found = self.anneal(start, options.steps, 0.1);
            if grouped {
                let mut placement = Placement::default();
                found.0.expand(&mut placement);
                let single = State::single(&placement);
                let tuned = self.anneal(single, options.steps.div_ceil(3), 0.02);
                if Self::better(&tuned.1, &found.1) {
                    found = tuned;
                }
            }
            if best
                .as_ref()
                .is_none_or(|best| Self::better(&found.1, &best.1))
            {
                best = Some(found);
            }
        }
        let (state, routing) = best.expect("at least one number of rows");
        let mut placement = Placement::default();
        state.expand(&mut placement);
        Placed { placement, routing }
    }
}
