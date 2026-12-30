//! Router whose paths are a part of the search state (`JointRouter` of `packages/engine/src/rows/jointRouter.ts`).
//!
//! Random numbers are drawn in the order of the TypeScript code, so the same seed makes the same moves.

use crate::geometry::{Geometry, Placement};
use crate::json::{write_ints, Json};
use crate::paths::{enter_dir, link_range, PathCache, Route, Visit, EPSILON, MAX_STEP};
use crate::plain::Random;
use crate::problem::Problem;
use crate::route::{
    belt_net, fluid_net, Assembly, Channels, Columns, FluidScratch, Layout, PipeChoice, Routed,
};
use std::cell::Cell;
use std::fmt::Write;
use std::rc::Rc;

/// Most passes of one path.
const MAX_LEGS: usize = 6;
const PIPE_OPTIONS: usize = 4;
/// Price of a flaw of a path, tracks.
pub const FLAW_TRACKS: i32 = 5;
const MAX_FLAWS: i32 = 3;
/// Price of a net without a path, tracks.
pub const ABSENT_TRACKS: i32 = 60;
/// Price of a segment without a place, tracks (`DROPPED_TRACKS`).
pub const DROPPED_TRACKS: i32 = 8;

/// Pass through a channel; `pins` are numbers in `Problem::solids[net]`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Leg {
    pub channel: i32,
    pub dir: i32,
    pub shift: i32,
    pub pins: Vec<u16>,
}

impl Clone for Leg {
    fn clone(&self) -> Self {
        Leg {
            pins: self.pins.clone(),
            ..*self
        }
    }

    fn clone_from(&mut self, other: &Self) {
        self.pins.clone_from(&other.pins);
        self.channel = other.channel;
        self.dir = other.dir;
        self.shift = other.shift;
    }
}

/// Choice of every net; with the placement it defines the layout.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Selection {
    pub belts: Vec<Option<Rc<Vec<Leg>>>>,
    pub pipes: Vec<Option<Rc<PipeChoice>>>,
}

impl Selection {
    /// `StoredSelection`: net -> `[channel, dir, shift, ...pins]` per pass; pipe -> `[option, ...shifts]`.
    pub fn from_json(json: &Json, problem: &Problem) -> Result<Selection, String> {
        let nets = problem.nets.len();
        let mut selection = Selection {
            belts: vec![None; nets],
            pipes: vec![None; nets],
        };
        let entries = |name: &str| -> Result<Vec<(usize, Json)>, String> {
            match json.field(name)? {
                Json::Object(fields) => fields
                    .iter()
                    .map(|(net, value)| match net.parse::<usize>() {
                        Ok(net) if net < nets => Ok((net, value.clone())),
                        _ => Err(format!("unknown net {net}")),
                    })
                    .collect(),
                _ => Err(format!("{name} is not an object")),
            }
        };
        for (net, value) in entries("belts")? {
            let Json::List(legs) = value else {
                return Err("a path is a list of passes".into());
            };
            let pins = problem.solids[net].len();
            let legs = legs
                .iter()
                .map(|leg| {
                    let words = leg.ints()?;
                    let [channel, dir, shift, own @ ..] = &words[..] else {
                        return Err("a pass is [channel, dir, shift, ...pins]".to_string());
                    };
                    if !matches!(dir, 1 | -1)
                        || own.iter().any(|&pin| pin < 0 || pin as usize >= pins)
                    {
                        return Err(format!("bad pass of net {net}"));
                    }
                    Ok(Leg {
                        channel: *channel,
                        dir: *dir,
                        shift: *shift,
                        pins: own.iter().map(|&pin| pin as u16).collect(),
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            selection.belts[net] = Some(Rc::new(legs));
        }
        for (net, value) in entries("pipes")? {
            let words = value.ints()?;
            if let [option, shifts @ ..] = &words[..] {
                if *option < 0 {
                    return Err(format!("bad entrance of net {net}"));
                }
                selection.pipes[net] = Some(Rc::new(PipeChoice {
                    option: *option,
                    shifts: shifts.to_vec(),
                }));
            }
        }
        for (net, spec) in problem.nets.iter().enumerate() {
            if spec.fluid && selection.pipes[net].is_none() {
                selection.pipes[net] = Some(Rc::default());
            }
        }
        Ok(selection)
    }

    /// The same paths after rows moved (`renumber`): every port stays on its face; a pass whose ports came to different
    /// channels splits.
    pub fn renumber(
        &self,
        problem: &Problem,
        geometry: &Geometry,
        moved: &[Option<usize>],
        rows: usize,
    ) -> Selection {
        let belts = self.belts.iter().enumerate().map(|(net, legs)| {
            let legs = legs.as_ref()?;
            let mut next: Vec<Leg> = Vec::with_capacity(legs.len());
            for leg in legs.iter() {
                let own = next.len();
                for &pin in &leg.pins {
                    let machine = problem.solids[net][pin as usize].machine;
                    let row = geometry.machines[machine].row;
                    let to = moved[row as usize].expect("a row of machines") as i32;
                    let channel = to + leg.channel - row;
                    match next[own..].iter_mut().find(|part| part.channel == channel) {
                        Some(part) => part.pins.push(pin),
                        None => next.push(Leg {
                            channel,
                            pins: vec![pin],
                            ..*leg
                        }),
                    }
                }
            }
            Some(Rc::new(next))
        });
        let pipes = self.pipes.iter().map(|pipe| {
            let pipe = pipe.as_ref()?;
            let mut shifts = vec![0; rows];
            for (&shift, to) in pipe.shifts.iter().zip(moved) {
                if let Some(to) = *to {
                    shifts[to] = shift;
                }
            }
            Some(Rc::new(PipeChoice {
                option: pipe.option,
                shifts,
            }))
        });
        Selection {
            belts: belts.collect(),
            pipes: pipes.collect(),
        }
    }

    pub fn write_json(&self, out: &mut String) {
        let mut first = true;
        let mut name = |out: &mut String, net: usize| {
            let _ = write!(out, "{}\"{net}\":", if first { "" } else { "," });
            first = false;
        };
        out.push_str("{\"belts\":{");
        for (net, legs) in self.belts.iter().enumerate() {
            let Some(legs) = legs else { continue };
            name(out, net);
            out.push('[');
            for (index, leg) in legs.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                let pins = leg.pins.iter().map(|&pin| i32::from(pin));
                write_ints(
                    out,
                    [leg.channel, leg.dir, leg.shift].into_iter().chain(pins),
                );
            }
            out.push(']');
        }
        out.push_str("},\"pipes\":{");
        first = true;
        let mut name = |out: &mut String, net: usize| {
            let _ = write!(out, "{}\"{net}\":", if first { "" } else { "," });
            first = false;
        };
        for (net, pipe) in self.pipes.iter().enumerate() {
            let Some(pipe) = pipe else { continue };
            name(out, net);
            write_ints(
                out,
                std::iter::once(pipe.option).chain(pipe.shifts.iter().copied()),
            );
        }
        out.push_str("}}");
    }
}

/// Port of a net on the current placement.
#[derive(Clone, Copy, Debug)]
struct Port {
    machine: u32,
    out: bool,
    flows: [f64; 2],
    row: i32,
    x: i32,
    end: i32,
    /// Faces in reach of an arm: the channel above the row, the channel below it.
    above: bool,
    below: bool,
}

impl Port {
    #[inline]
    fn reaches(&self, channel: i32) -> bool {
        if self.row == channel {
            self.above
        } else {
            self.row == channel - 1 && self.below
        }
    }
}

/// Placement with all that follows from it alone.
#[derive(Debug, Default)]
pub struct Place {
    pub placement: Placement,
    pub geometry: Geometry,
    /// Ports of all nets one after another; `ends[net]` is the end of its part.
    ports: Vec<Port>,
    ends: Vec<u32>,
}

impl Place {
    /// Recomputes everything from `self.placement`.
    pub fn update(&mut self, problem: &Problem) {
        self.geometry.place(problem, &self.placement);
        self.ports.clear();
        self.ends.clear();
        for pins in &problem.solids {
            for pin in pins {
                let placed = self.geometry.machines[pin.machine];
                let kind = problem.kind(pin.machine);
                // A machine lower than its row is reached only from the side it is pressed to.
                let gap = self.geometry.row_heights[placed.row as usize] != kind.height;
                self.ports.push(Port {
                    machine: pin.machine as u32,
                    out: pin.out,
                    flows: kind.solids[pin.pin].flows,
                    row: placed.row,
                    x: placed.x,
                    end: placed.x + kind.width - 1,
                    above: !gap || placed.dy == 0,
                    below: !gap || placed.dy != 0,
                });
            }
            self.ends.push(self.ports.len() as u32);
        }
    }

    fn ports(&self, net: usize) -> &[Port] {
        let from = if net == 0 { 0 } else { self.ends[net - 1] };
        &self.ports[from as usize..self.ends[net] as usize]
    }
}

/// Nets of a layout: paths of belts and their segments.
#[derive(Debug, Default)]
struct Nets {
    routes: Vec<Route>,
    /// Whether `routes[net]` is a path at all.
    valid: Vec<bool>,
    routed: Vec<Routed>,
    present: Vec<bool>,
    /// Memory of the channels (`Channels::generation`) the numbers in `routed` belong to.
    generation: Cell<u32>,
}

impl Nets {
    fn sized(count: usize) -> Nets {
        Nets {
            routes: (0..count).map(|_| Route::default()).collect(),
            valid: vec![false; count],
            routed: vec![Routed::default(); count],
            present: vec![false; count],
            generation: Cell::new(0),
        }
    }
}

impl Layout for Nets {
    #[inline]
    fn net(&self, net: usize) -> Option<&Routed> {
        self.present[net].then(|| &self.routed[net])
    }
}

/// Neighbour of a layout that differs in a few nets.
struct Changed<'a> {
    base: &'a Nets,
    next: &'a Nets,
    changed: &'a [bool],
}

impl Layout for Changed<'_> {
    #[inline]
    fn net(&self, net: usize) -> Option<&Routed> {
        if self.changed[net] {
            self.next.net(net)
        } else {
            self.base.net(net)
        }
    }
}

/// Evaluated point of the search.
#[derive(Debug, Default)]
pub struct Point {
    pub place: Place,
    pub selection: Selection,
    nets: Nets,
    pub assembly: Assembly,
}

impl Point {
    pub fn new(problem: &Problem) -> Point {
        let nets = problem.nets.len();
        Point {
            selection: Selection {
                belts: vec![None; nets],
                pipes: vec![None; nets],
            },
            nets: Nets::sized(nets),
            ..Default::default()
        }
    }

    /// Segments of the nets, for drawing.
    pub fn layout(&self) -> &impl Layout {
        &self.nets
    }
}

/// Move of the paths, held by the router until `accept`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Varied {
    Belt(usize),
    Pipe(usize),
}

pub struct JointRouter<'a> {
    pub problem: &'a Problem,
    pub channels: Channels,
    paths: PathCache,
    passing: f64,
    /// Price of a flaw of a path, tracks.
    flaw: i32,
    columns: Columns,
    fluid: FluidScratch,
    /// Neighbour under evaluation: its nets, layout, and the new choice.
    next: Nets,
    changed: Vec<bool>,
    pub trial: Assembly,
    legs: Vec<Leg>,
    pipe: PipeChoice,
    order: Vec<u16>,
}

impl<'a> JointRouter<'a> {
    pub fn new(problem: &'a Problem, dropped: i32, passing: f64, flaw: i32) -> JointRouter<'a> {
        let nets = problem.nets.len();
        JointRouter {
            problem,
            channels: Channels::new(problem, dropped, ABSENT_TRACKS),
            paths: PathCache::default(),
            passing,
            flaw,
            columns: Columns::default(),
            fluid: FluidScratch::default(),
            next: Nets::sized(nets),
            changed: vec![false; nets],
            trial: Assembly::default(),
            legs: Vec::new(),
            pipe: PipeChoice::default(),
            order: Vec::new(),
        }
    }

    /// Path of the passes with the count of its flaws in `out`; `false`: there is no such path, since arms do not reach
    /// or a crossing has no room.
    fn path_of(&mut self, net: usize, legs: &[Leg], place: &Place, out: &mut Route) -> bool {
        let spec = &self.problem.nets[net];
        let ports = place.ports(net);
        let width = place.geometry.width;
        out.clear();
        let (Some(first), Some(last)) = (legs.first(), legs.last()) else {
            return false;
        };
        if legs.len() > MAX_LEGS {
            return false;
        }
        let enter = enter_dir(spec);
        if spec.from_outside && enter.is_some_and(|enter| first.dir != enter) {
            return false;
        }
        if spec.to_outside && enter.is_some_and(|enter| last.dir != -enter) {
            return false;
        }
        if legs.iter().any(|leg| {
            leg.pins.is_empty()
                || leg
                    .pins
                    .iter()
                    .any(|&pin| !ports[pin as usize].reaches(leg.channel))
        }) {
            return false;
        }
        let items = if spec.paired { 2 } else { 1 };
        let total = ports.iter().filter(|port| port.out).count();
        let mut level = [0.0f64; 2];
        let mut lanes = [[0.0f64; 2]; 2];
        let mut made = 0;
        for leg in legs {
            let &Leg {
                channel,
                dir,
                shift,
                ..
            } = leg;
            self.order.clone_from(&leg.pins);
            self.order.sort_by(|&a, &b| {
                let (a, b) = (&ports[a as usize], &ports[b as usize]);
                (dir * (a.x - b.x))
                    .cmp(&0)
                    .then(b.out.cmp(&a.out))
                    .then(a.row.cmp(&b.row))
            });
            let sorted = || self.order.iter().map(|&pin| &ports[pin as usize]);
            let producers = sorted().filter(|port| port.out).count();
            for item in 0..items {
                // A consumer with producers after it on the belt takes from a moving flow (`passing`).
                let last = if spec.from_outside {
                    0
                } else if made + producers < total {
                    self.order.len()
                } else {
                    sorted()
                        .rposition(|port| port.out && port.flows[item] != 0.0)
                        .unwrap_or(0)
                };
                for (index, port) in sorted().enumerate() {
                    let flow = port.flows[item];
                    if port.out {
                        level[item] += flow;
                        lanes[item][usize::from((port.row < channel) == (dir == 1))] += flow;
                    } else {
                        let share = if index < last { self.passing } else { 1.0 };
                        if !spec.from_outside && level[item] - share * flow < -1e-4 {
                            out.flaws += 1;
                        }
                        level[item] -= flow;
                    }
                }
            }
            for lane in 0..2 {
                let (a, b) = (lanes[0][lane], lanes[1][lane]);
                if (a > EPSILON && b > EPSILON) || a.max(b) > self.problem.lane_rate + EPSILON {
                    out.flaws += 1;
                }
            }
            made += producers;
            let from = out.pins.len() as u32;
            out.pins
                .extend(sorted().map(|port| (port.machine, port.row < channel)));
            let visit = Visit {
                channel,
                dir,
                shift,
                lo: sorted().map(|port| port.x).min().unwrap_or(0),
                hi: sorted().map(|port| port.end).max().unwrap_or(0),
                from,
                to: out.pins.len() as u32,
            };
            if let Some(before) = out.visits.last().copied() {
                let jump = channel - before.channel;
                if jump.abs() > MAX_STEP {
                    return false;
                }
                let mut previous = before;
                let mut pass = before.channel + jump.signum();
                while jump != 0 && pass != channel {
                    let crossing = Visit::crossing(pass);
                    if link_range(&previous, &crossing, width).is_none() {
                        return false;
                    }
                    out.visits.push(crossing);
                    previous = crossing;
                    pass += jump.signum();
                }
                if link_range(&previous, &visit, width).is_none() {
                    return false;
                }
            }
            out.visits.push(visit);
        }
        true
    }

    /// The shortest path of the enumeration, or a random one of it.
    fn listed(
        &mut self,
        net: usize,
        place: &Place,
        random: Option<&mut Random>,
        out: &mut Vec<Leg>,
    ) -> bool {
        let paths = self.paths.paths(self.problem, net, &place.geometry);
        if paths.is_empty() {
            return false;
        }
        let route = &paths[random.map_or(0, |random| random.pick(paths.len()))];
        let ports = place.ports(net);
        out.clear();
        for visit in route.visits.iter().filter(|visit| !visit.bare()) {
            let pins = route.pins[visit.pins()].iter().map(|&(machine, top)| {
                let row = visit.channel - i32::from(top);
                ports
                    .iter()
                    .position(|port| port.machine == machine && port.row == row)
                    .expect("the path visits ports of its net") as u16
            });
            out.push(Leg {
                channel: visit.channel,
                dir: visit.dir,
                shift: 0,
                pins: pins.collect(),
            });
        }
        true
    }

    /// Path of a neighbouring placement: ports whose machine is still at the channel of the pass stay, the others join
    /// a pass or make a new one. The path is left in `path`, its route in `route`; returns whether it is a path.
    fn adapt(
        &mut self,
        net: usize,
        place: &Place,
        random: &mut Random,
        path: &mut Vec<Leg>,
        route: &mut Route,
    ) -> bool {
        let ports = place.ports(net);
        let mut loose: Vec<u16> = Vec::new();
        for leg in path.iter_mut() {
            let channel = leg.channel;
            leg.pins.retain(|&pin| {
                let fits = ports[pin as usize].reaches(channel);
                if !fits {
                    loose.push(pin);
                }
                fits
            });
        }
        path.retain(|leg| !leg.pins.is_empty());
        let shortest = |router: &mut Self, path: &mut Vec<Leg>, route: &mut Route| {
            if router.listed(net, place, None, path) {
                let legs = std::mem::take(path);
                let valid = router.path_of(net, &legs, place, route);
                *path = legs;
                valid
            } else {
                path.clear();
                false
            }
        };
        if loose.len() > 4 {
            return shortest(self, path, route);
        }
        for pin in loose {
            let port = ports[pin as usize];
            // Joining a pass more often gives a short path, so it comes first; new passes take a random direction.
            enum Way {
                Join(usize),
                New(i32, usize, i32),
            }
            let mut ways: Vec<Way> = Vec::with_capacity(16);
            for (channel, reached) in [(port.row, port.above), (port.row + 1, port.below)] {
                if !reached {
                    continue;
                }
                ways.extend(
                    path.iter()
                        .enumerate()
                        .filter(|(_, leg)| leg.channel == channel)
                        .map(|(at, _)| Way::Join(at)),
                );
                if path.len() < MAX_LEGS {
                    for at in 0..=path.len() {
                        ways.push(Way::New(channel, at, direction(random)));
                    }
                }
            }
            if ways.is_empty() {
                return shortest(self, path, route);
            }
            let chosen = if random.draw() < 0.7 {
                0
            } else {
                random.pick(ways.len())
            };
            match ways[chosen] {
                Way::Join(at) => path[at].pins.push(pin),
                Way::New(channel, at, dir) => path.insert(
                    at,
                    Leg {
                        channel,
                        dir,
                        shift: 0,
                        pins: vec![pin],
                    },
                ),
            }
        }
        if self.path_of(net, path, place, route) {
            return true;
        }
        let mut other = Vec::new();
        if self.listed(net, place, None, &mut other) {
            *path = other;
            return self.path_of(net, path, place, route);
        }
        false
    }

    /// Choice for a placement without an earlier one: the shortest path of every net.
    pub fn initial(&mut self, point: &mut Point) {
        for net in 0..self.problem.nets.len() {
            let fluid = self.problem.nets[net].fluid;
            let mut legs = Vec::new();
            let found = !fluid && self.listed(net, &point.place, None, &mut legs);
            point.selection.belts[net] = found.then(|| Rc::new(legs));
            point.selection.pipes[net] = fluid.then(Rc::default);
        }
    }

    /// Other prices of all that makes a layout unsolvable, tracks.
    pub fn set_prices(&mut self, dropped: i32, flaw: i32, absent: i32) {
        self.channels.set_prices(dropped, absent);
        self.flaw = flaw;
    }

    /// Resolves the paths of the point's own selection.
    pub fn resolve(&mut self, point: &mut Point) {
        for net in 0..self.problem.nets.len() {
            point.nets.valid[net] = match &point.selection.belts[net] {
                Some(legs) => self.path_of(net, legs, &point.place, &mut point.nets.routes[net]),
                None => false,
            };
        }
    }

    /// Choice of a neighbouring placement: `point.place` is already updated, `from` is the choice before the move.
    pub fn carry(&mut self, from: &Selection, point: &mut Point, random: &mut Random) {
        for net in 0..self.problem.nets.len() {
            point.selection.pipes[net].clone_from(&from.pipes[net]);
            let belt = &mut point.selection.belts[net];
            let route = &mut point.nets.routes[net];
            let valid = &mut point.nets.valid[net];
            if self.problem.nets[net].fluid || self.problem.solids[net].is_empty() {
                *belt = None;
                *valid = false;
                continue;
            }
            match &from.belts[net] {
                None => {
                    let mut legs = Vec::new();
                    let found = self.listed(net, &point.place, None, &mut legs);
                    *valid = found && self.path_of(net, &legs, &point.place, route);
                    *belt = found.then(|| Rc::new(legs));
                }
                Some(legs) => {
                    if self.path_of(net, legs, &point.place, route) {
                        *valid = true;
                        belt.clone_from(&from.belts[net]);
                    } else {
                        let mut path = Vec::clone(legs);
                        *valid = self.adapt(net, &point.place, random, &mut path, route);
                        // `listed` without paths leaves nothing: the net has no choice then.
                        *belt = (!path.is_empty()).then(|| Rc::new(path));
                    }
                }
            }
        }
    }

    fn prepare(&mut self, nets: &Nets) {
        self.channels.prepare();
        if nets.generation.replace(self.channels.generation) != self.channels.generation {
            nets.routed.iter().for_each(Routed::forget_ids);
        }
    }

    /// Segments of one net; `false`: it has no path on this placement.
    fn draw(
        &mut self,
        net: usize,
        pipe: Option<&PipeChoice>,
        place: &Place,
        belt: Option<&Route>,
        out: &mut Routed,
    ) -> bool {
        if let Some(pipe) = pipe {
            let flipped = &place.placement.flipped;
            let options = [pipe.option, 0];
            let tries = if pipe.option == 0 { 1 } else { 2 };
            return options[..tries].iter().any(|&option| {
                fluid_net(
                    self.problem,
                    net,
                    option,
                    &pipe.shifts,
                    flipped,
                    &place.geometry,
                    &mut self.columns,
                    &mut self.fluid,
                    out,
                )
            });
        }
        belt.is_some_and(|route| {
            belt_net(
                self.problem,
                net,
                route,
                &place.geometry,
                &mut self.columns,
                out,
            )
        })
    }

    /// Whole layout of a point whose paths are resolved. `false`: the cost is above `limit`.
    pub fn evaluate(&mut self, point: &mut Point, limit: f64) -> bool {
        self.prepare(&point.nets);
        self.columns.reset(&point.place.geometry);
        let (mut missing, mut flaws) = (0, 0);
        point.nets.present.fill(false);
        for &net in &self.problem.live {
            let mut routed = std::mem::take(&mut point.nets.routed[net]);
            let pipe = point.selection.pipes[net]
                .as_deref()
                .filter(|_| self.problem.nets[net].fluid);
            let belt = point.nets.valid[net].then(|| &point.nets.routes[net]);
            flaws += belt.map_or(0, |route| route.flaws.min(MAX_FLAWS));
            let present = self.draw(net, pipe, &point.place, belt, &mut routed);
            point.nets.routed[net] = routed;
            point.nets.present[net] = present;
            missing += i32::from(!present);
        }
        self.channels.assemble(
            self.problem,
            &point.place.geometry,
            &point.place.placement.flipped,
            &point.nets,
            missing,
            flaws * self.flaw,
            limit,
            &mut point.assembly,
        )
    }

    /// Neighbour of `point` after `vary`; the layout goes to `self.trial`. Only nets that the move may touch are built
    /// again: the changed one and later ones with crossings, since those take columns after it.
    pub fn evaluate_varied(&mut self, point: &Point, varied: Varied, limit: f64) -> bool {
        self.prepare(&point.nets);
        self.columns.reset(&point.place.geometry);
        let (Varied::Belt(target) | Varied::Pipe(target)) = varied;
        let (mut missing, mut flaws) = (0, 0);
        self.changed.fill(false);
        let kind = self.problem.nets[target].fluid;
        for &net in &self.problem.live {
            let fluid = self.problem.nets[net].fluid;
            let own = net == target;
            // Belts and pipes cross rows in columns of their own.
            let follows = net > target
                && fluid == kind
                && (!point.nets.present[net] || point.nets.routed[net].crosses());
            let present = if own || follows {
                let mut routed = std::mem::take(&mut self.next.routed[net]);
                let route = std::mem::take(&mut self.next.routes[net]);
                let choice = std::mem::take(&mut self.pipe);
                let pipe = if own && fluid {
                    Some(&choice)
                } else {
                    point.selection.pipes[net].as_deref().filter(|_| fluid)
                };
                let belt = if own {
                    (!fluid).then_some(&route)
                } else {
                    point.nets.valid[net].then(|| &point.nets.routes[net])
                };
                flaws += belt.map_or(0, |route| route.flaws.min(MAX_FLAWS));
                let present = self.draw(net, pipe, &point.place, belt, &mut routed);
                self.pipe = choice;
                self.next.routes[net] = route;
                self.next.routed[net] = routed;
                self.next.present[net] = present;
                self.changed[net] = true;
                present
            } else {
                if point.nets.valid[net] {
                    flaws += point.nets.routes[net].flaws.min(MAX_FLAWS);
                }
                let present = point.nets.present[net];
                if present && net < target {
                    for (row, x) in point.nets.routed[net].crossings() {
                        self.columns.take(row, x, fluid);
                    }
                }
                present
            };
            missing += i32::from(!present);
        }
        let layout = Changed {
            base: &point.nets,
            next: &self.next,
            changed: &self.changed,
        };
        self.channels.assemble(
            self.problem,
            &point.place.geometry,
            &point.place.placement.flipped,
            &layout,
            missing,
            flaws * self.flaw,
            limit,
            &mut self.trial,
        )
    }

    /// Neighbour of `evaluate_varied`, for drawing.
    pub fn varied_layout<'b>(&'b self, point: &'b Point) -> impl Layout + 'b {
        Changed {
            base: &point.nets,
            next: &self.next,
            changed: &self.changed,
        }
    }

    /// The neighbour of the last `evaluate_varied` becomes the point.
    pub fn accept(&mut self, point: &mut Point, varied: Varied) {
        for net in 0..self.changed.len() {
            if self.changed[net] {
                std::mem::swap(&mut point.nets.routed[net], &mut self.next.routed[net]);
                point.nets.present[net] = self.next.present[net];
            }
        }
        match varied {
            Varied::Belt(net) => {
                std::mem::swap(&mut point.nets.routes[net], &mut self.next.routes[net]);
                point.nets.valid[net] = true;
                let belt = &mut point.selection.belts[net];
                // The old path is reused unless another point still holds it.
                match belt.as_mut().and_then(Rc::get_mut) {
                    Some(legs) => std::mem::swap(legs, &mut self.legs),
                    None => *belt = Some(Rc::new(self.legs.clone())),
                }
            }
            Varied::Pipe(net) => {
                point.selection.pipes[net] = Some(Rc::new(self.pipe.clone()));
            }
        }
        std::mem::swap(&mut point.assembly, &mut self.trial);
    }

    /// Move of the choice: one net, more often from an unsolvable channel, takes another path. `None`: nothing found.
    pub fn vary(&mut self, point: &Point, random: &mut Random) -> Option<Varied> {
        let assembly = &point.assembly;
        let blocked = &assembly.blocked;
        let stuck = if !blocked.is_empty() && random.draw() < 0.75 {
            &assembly.channels[blocked[random.pick(blocked.len())]].segs[..]
        } else {
            &[]
        };
        let live = &self.problem.live;
        // A net without a path is not seen in the channels, so it is chosen apart.
        let absent = live.len() - assembly.routed;
        let net = if absent > 0 && random.draw() < 0.5 {
            let at = random.pick(absent);
            *live
                .iter()
                .filter(|&&net| !point.nets.present[net])
                .nth(at)
                .expect("counted above")
        } else if !stuck.is_empty() {
            stuck[random.pick(stuck.len())].0 as usize
        } else {
            live[random.pick(live.len())]
        };
        let spec = &self.problem.nets[net];
        let rows = point.place.geometry.row_heights.len();
        if spec.fluid {
            let known = point.selection.pipes[net].as_deref()?;
            self.pipe.clone_from(known);
            if (spec.from_outside || spec.to_outside) && random.draw() < 0.4 {
                self.pipe.option = random.pick(PIPE_OPTIONS) as i32;
            } else {
                let row = random.pick(rows);
                self.pipe.shifts.resize(rows, 0);
                self.pipe.shifts[row] = random.pick(5) as i32;
            }
            return Some(Varied::Pipe(net));
        }
        let known = point.selection.belts[net].clone();
        let mut legs = std::mem::take(&mut self.legs);
        let mut route = std::mem::take(&mut self.next.routes[net]);
        let mut found = false;
        for _ in 0..if known.is_some() { 8 } else { 60 } {
            if self.tweak(net, known.as_deref(), &point.place, random, &mut legs)
                && self.path_of(net, &legs, &point.place, &mut route)
            {
                found = true;
                break;
            }
        }
        self.legs = legs;
        self.next.routes[net] = route;
        found.then_some(Varied::Belt(net))
    }

    /// Random path of a net the enumeration gave nothing for: producers, then consumers.
    fn drawn(&self, ports: &[Port], random: &mut Random, out: &mut Vec<Leg>) {
        out.clear();
        // Role whose passes the leg takes: producers and consumers of a channel more often share one.
        let mut keys: Vec<(i32, Option<bool>)> = Vec::new();
        for role in [true, false] {
            let mut rows: Vec<i32> = Vec::new();
            for port in ports.iter().filter(|port| port.out == role) {
                if !rows.contains(&port.row) {
                    rows.push(port.row);
                }
            }
            for at in (1..rows.len()).rev() {
                rows.swap(at, random.pick(at + 1));
            }
            for row in rows {
                let own = || {
                    (0..ports.len()).filter(|&pin| ports[pin].row == row && ports[pin].out == role)
                };
                let below = own().all(|pin| ports[pin].below)
                    && (random.draw() < 0.5 || !own().all(|pin| ports[pin].above));
                let channel = row + i32::from(below);
                let key = (channel, (random.draw() >= 0.7).then_some(role));
                let at = keys.iter().position(|other| *other == key);
                let at = at.unwrap_or_else(|| {
                    keys.push(key);
                    out.push(Leg {
                        channel,
                        dir: direction(random),
                        shift: 0,
                        pins: Vec::new(),
                    });
                    out.len() - 1
                });
                out[at].pins.extend(own().map(|pin| pin as u16));
            }
        }
    }

    /// Changed copy of the path in `path`; `false`: the move does not apply.
    fn tweak(
        &mut self,
        net: usize,
        legs: Option<&Vec<Leg>>,
        place: &Place,
        random: &mut Random,
        path: &mut Vec<Leg>,
    ) -> bool {
        let ports = place.ports(net);
        let roll = random.draw();
        let Some(legs) = legs else {
            if !self.listed(net, place, Some(random), path) {
                self.drawn(ports, random, path);
            }
            return true;
        };
        if roll < 0.1 {
            return self.listed(net, place, Some(random), path);
        }
        path.clone_from(legs);
        let at = random.pick(path.len());
        let dir = direction(random);
        let row_of = |pin: u16| ports[pin as usize].row;
        let column = |&pin: &u16| ports[pin as usize].x;
        if roll < 0.35 {
            // Ports of one row, all or a part from an end, move to the other face.
            let leg = &mut path[at];
            let row = row_of(leg.pins[random.pick(leg.pins.len())]);
            let mut own: Vec<u16> = leg
                .pins
                .iter()
                .copied()
                .filter(|&pin| row_of(pin) == row)
                .collect();
            own.sort_by_key(column);
            let cut = if random.draw() < 0.6 {
                own.len()
            } else {
                1 + random.pick(own.len())
            };
            let moved = if random.draw() < 0.5 {
                &own[..cut]
            } else {
                &own[own.len() - cut..]
            };
            leg.pins.retain(|pin| !moved.contains(pin));
            let channel = if leg.channel == row { row + 1 } else { row };
            let hosts = path.iter().filter(|leg| leg.channel == channel).count();
            if hosts > 0 && random.draw() < 0.6 {
                let host = random.pick(hosts);
                path.iter_mut()
                    .filter(|leg| leg.channel == channel)
                    .nth(host)
                    .expect("counted above")
                    .pins
                    .extend_from_slice(moved);
            } else {
                let place = if random.draw() < 0.5 {
                    at + random.pick(2)
                } else {
                    random.pick(path.len() + 1)
                };
                path.insert(
                    place,
                    Leg {
                        channel,
                        dir,
                        shift: 0,
                        pins: moved.to_vec(),
                    },
                );
            }
        } else if roll < 0.47 {
            path[at].dir = -path[at].dir;
        } else if roll < 0.57 {
            let leg = path.remove(at);
            let to = random.pick(path.len() + 1);
            path.insert(to, leg);
        } else if roll < 0.7 {
            // The pass splits by row or by column.
            let leg = &mut path[at];
            if leg.pins.len() < 2 {
                return false;
            }
            leg.pins.sort_by_key(column);
            let row = row_of(leg.pins[0]);
            let cut = 1 + random.pick(leg.pins.len() - 1);
            let by_row = random.draw() < 0.6 && leg.pins.iter().any(|&pin| row_of(pin) != row);
            let moved: Vec<u16> = if by_row {
                leg.pins
                    .iter()
                    .copied()
                    .filter(|&pin| row_of(pin) == row)
                    .collect()
            } else {
                leg.pins[..cut].to_vec()
            };
            leg.pins.retain(|pin| !moved.contains(pin));
            let split = Leg {
                channel: leg.channel,
                dir: if by_row { dir } else { leg.dir },
                shift: 0,
                pins: moved,
            };
            path.insert(at + random.pick(2), split);
        } else if roll < 0.8 {
            let channel = path[at].channel;
            let Some(other) =
                (0..path.len()).find(|&index| index != at && path[index].channel == channel)
            else {
                return false;
            };
            let pins = std::mem::take(&mut path[other].pins);
            path[at].pins.extend(pins);
            path.remove(other);
        } else if roll < 0.95 {
            path[at].shift = random.pick(5) as i32;
        } else {
            path.reverse();
            for leg in path.iter_mut() {
                leg.dir = -leg.dir;
            }
        }
        path.retain(|leg| !leg.pins.is_empty());
        true
    }
}

/// `random() < 0.5 ? 1 : -1`.
fn direction(random: &mut Random) -> i32 {
    if random.draw() < 0.5 {
        1
    } else {
        -1
    }
}
