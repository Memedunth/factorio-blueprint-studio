//! Belt paths of one net (`beltPaths` of `packages/engine/src/rows/route.ts`): the shortest ways of one belt without
//! splitters past its producers and then its consumers.

use crate::channel::PairHasher;
use crate::geometry::Geometry;
use crate::problem::{Net, Problem, Side};
use std::collections::HashMap;
use std::hash::BuildHasherDefault;
use std::rc::Rc;

pub const EPSILON: f64 = 1e-6;
/// Paths kept per net (`keepPaths`).
pub const KEEP_PATHS: usize = 16;
const KEEP_PER_FACES: usize = 2;
/// Channels a belt may cross at once without stopping at ports.
pub const MAX_STEP: i32 = 3;
pub const PASSING_SHARE: f64 = 3.0;
/// The enumeration gives up beyond this many groups of ports.
const MAX_CLUSTERS: usize = 7;
/// Most passes of one path, without the crossed channels.
const MAX_SWEEPS: usize = 5;
const MAX_CACHED: usize = 4_000;

/// One pass of a belt through a channel; `from..to` are its pins in `Route::pins`. Without pins the net only crosses
/// the channel on its way to a farther row.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Visit {
    pub channel: i32,
    pub dir: i32,
    /// Which free column, by distance, takes the crossing after this visit.
    pub shift: i32,
    pub lo: i32,
    pub hi: i32,
    pub from: u32,
    pub to: u32,
}

impl Visit {
    #[inline]
    pub fn bare(&self) -> bool {
        self.from == self.to
    }

    pub fn crossing(channel: i32) -> Visit {
        Visit {
            channel,
            dir: 1,
            ..Default::default()
        }
    }

    #[inline]
    pub fn pins(&self) -> std::ops::Range<usize> {
        self.from as usize..self.to as usize
    }
}

/// Port of a visit: the machine and whether it stands above the channel.
pub type PortRef = (u32, bool);

/// Path of a belt: visits with their ports.
#[derive(Debug, Default)]
pub struct Route {
    pub visits: Vec<Visit>,
    pub pins: Vec<PortRef>,
    pub length: i32,
    /// Consumers short of flow and overfull or mixed lanes (`JointRouter.pathOf`).
    pub flaws: i32,
}

impl Route {
    pub fn clear(&mut self) {
        self.visits.clear();
        self.pins.clear();
        self.length = 0;
        self.flaws = 0;
    }
}

/// Columns where a belt may go from one visit to the next: outside the machines of both.
#[inline]
pub fn link_range(from: &Visit, to: &Visit, width: i32) -> Option<(i32, i32)> {
    let mut low = 0;
    let mut high = width - 1;
    if !from.bare() {
        if from.dir == 1 {
            low = from.hi + 1;
        } else {
            high = from.lo - 1;
        }
    }
    if !to.bare() {
        if to.dir == 1 {
            high = high.min(to.lo - 1);
        } else {
            low = low.max(to.hi + 1);
        }
    }
    (low <= high).then_some((low, high))
}

/// Wished column of a crossing: right after the last port, and for a crossed channel where the belt entered it.
#[inline]
pub fn wish(from: &Visit, (low, high): (i32, i32), at: Option<i32>) -> i32 {
    if from.bare() {
        return low.max(high.min(at.expect("a crossed channel is entered from another one")));
    }
    if from.dir == 1 {
        low
    } else {
        high
    }
}

/// Direction in which a belt with a fixed side of the port plan enters the layout.
#[inline]
pub fn enter_dir(net: &Net) -> Option<i32> {
    net.side.map(|side| if side == Side::West { 1 } else { -1 })
}

/// Length of a way to another track of the same channel and of a crossing into the next one.
const LINK: i32 = 3;
const CROSSING: i32 = 6;

struct ClusterPin {
    machine: usize,
    x: i32,
    end: i32,
    flows: [f64; 2],
}

/// Ports of one role in one row.
struct Cluster {
    row: i32,
    out: bool,
    /// A producer of the second item only: its own cluster.
    second: bool,
    above: bool,
    below: bool,
    pins: Vec<ClusterPin>,
}

/// Pass through a channel with all ports of one or both of its faces.
struct Sweep {
    channel: i32,
    pins: Vec<PortRef>,
    lo: i32,
    hi: i32,
    /// `[dir == -1][item]`: largest shortage downstream.
    dip: [[f64; 2]; 2],
    passing: [[f64; 2]; 2],
    producers: usize,
    net: [f64; 2],
    /// Flow of producers when the belt runs east: `[item][lane]`.
    lanes: [[f64; 2]; 2],
}

fn sweep_of(channel: i32, parts: &[(bool, &Cluster)], items: usize) -> Sweep {
    let pins: Vec<(&ClusterPin, bool, bool)> = parts
        .iter()
        .flat_map(|&(top, cluster)| cluster.pins.iter().map(move |pin| (pin, top, cluster.out)))
        .collect();
    let dip = |dir: i32, producers_after: bool| {
        let mut sorted = pins.clone();
        sorted.sort_by(|a, b| (dir * (a.0.x - b.0.x)).cmp(&0).then(b.2.cmp(&a.2)));
        let mut lows = [0.0f64; 2];
        for (item, low) in lows.iter_mut().enumerate().take(items) {
            // Consumers before this place take from a moving belt.
            let last = if producers_after {
                sorted.len()
            } else {
                sorted
                    .iter()
                    .rposition(|(pin, _, out)| *out && pin.flows[item] != 0.0)
                    .unwrap_or(0)
            };
            let mut level = 0.0;
            for (index, (pin, _, out)) in sorted.iter().enumerate() {
                let flow = pin.flows[item];
                if *out {
                    level += flow;
                } else {
                    let share = if index < last { PASSING_SHARE } else { 1.0 };
                    *low = low.min(level - share * flow);
                    level -= flow;
                }
            }
        }
        lows
    };
    let mut net = [0.0; 2];
    let mut lanes = [[0.0; 2]; 2];
    for item in 0..items {
        for &(pin, top, out) in &pins {
            if out {
                net[item] += pin.flows[item];
                lanes[item][usize::from(top)] += pin.flows[item];
            } else {
                net[item] += -pin.flows[item];
            }
        }
    }
    Sweep {
        channel,
        lo: pins.iter().map(|(pin, ..)| pin.x).min().unwrap_or(0),
        hi: pins.iter().map(|(pin, ..)| pin.end).max().unwrap_or(0),
        dip: [dip(1, false), dip(-1, false)],
        passing: [dip(1, true), dip(-1, true)],
        producers: pins.iter().filter(|(.., out)| *out).count(),
        net,
        lanes,
        pins: pins
            .iter()
            .map(|&(pin, top, _)| (pin.machine as u32, top))
            .collect(),
    }
}

/// Ordered list that keeps the `limit` shortest routes.
fn insert(list: &mut Vec<Route>, route: Route, limit: usize) {
    let at = list
        .iter()
        .position(|other| other.length > route.length)
        .unwrap_or(list.len());
    list.insert(at, route);
    list.truncate(limit);
}

fn worst(list: &[Route], limit: usize) -> i32 {
    if list.len() < limit {
        i32::MAX
    } else {
        list[list.len() - 1].length
    }
}

/// Flows on the belt while an order of sweeps is built.
#[derive(Clone, Copy)]
struct Load {
    /// Items on the belt.
    level: [f64; 2],
    done: usize,
    made: usize,
    /// Directions of all passes that still may fit the lanes: bit `v` for the choice where pass `i` runs west when bit
    /// `i` of `v` is set (`Orders::fitting`).
    ways: u32,
}

/// Choices of directions where pass `index` runs west.
const WEST: [u32; MAX_SWEEPS] = [
    0xaaaa_aaaa,
    0xcccc_cccc,
    0xf0f0_f0f0,
    0xff00_ff00,
    0xffff_0000,
];

struct Orders<'a> {
    net: &'a Net,
    width: i32,
    lane_rate: f64,
    items: usize,
    producers: usize,
    list: Vec<Rc<Sweep>>,
    used: Vec<bool>,
    /// Visits so far; `from` holds the number of the sweep and `to` is `from + 1`.
    visits: Vec<Visit>,
    own: Vec<Route>,
    limit: i32,
}

impl Orders<'_> {
    fn worst(&self) -> i32 {
        self.limit.min(worst(&self.own, KEEP_PER_FACES))
    }

    /// Least length of a path that is `length` long when it comes to `sweep` at column `enter`: every pass runs along
    /// all its ports, every pass left costs its way there, and the last one may have to reach the edge. Only paths that
    /// would not be kept anyway are cut by it.
    fn least(&self, sweep: &Sweep, index: usize, dir: i32, length: i32, enter: Option<i32>) -> i32 {
        let run = match enter {
            Some(at) if dir == 1 => sweep.hi - at,
            Some(at) => at - sweep.lo,
            None => sweep.hi - sweep.lo,
        };
        let mut least = length + run + 1;
        let leave_dir = enter_dir(self.net).map(|dir| -dir);
        // Way from the last port of a pass to the edge of the layout.
        let east = |sweep: &Sweep| self.width - 1 - sweep.hi;
        let mut out = i32::MAX;
        for (at, other) in self.list.iter().enumerate() {
            if at == index || self.used[at] {
                continue;
            }
            // The first pass left in another channel needs a crossing; a second one of the same channel may be a link.
            let known = other.channel == sweep.channel
                || (0..at).any(|before| {
                    before != index
                        && !self.used[before]
                        && self.list[before].channel == other.channel
                });
            least += other.hi - other.lo + 2 + if known { LINK } else { CROSSING };
            if leave_dir != Some(-1) {
                out = out.min(east(other));
            }
            if leave_dir != Some(1) {
                out = out.min(other.lo);
            }
        }
        if !self.net.to_outside {
            return least;
        }
        if out == i32::MAX {
            out = if dir == 1 { east(sweep) } else { sweep.lo };
        }
        least + out
    }

    /// Directions of the passes with which the flow of all producers fits the lanes and no lane carries both items: the
    /// flow only grows along the belt, so an order with other directions fails sooner or later.
    fn fitting(&self) -> u32 {
        (0..1u32 << self.list.len())
            .filter(|choice| {
                let mut lanes = [[0.0f64; 2]; 2];
                for (index, sweep) in self.list.iter().enumerate() {
                    for (item, own) in lanes.iter_mut().enumerate() {
                        for (lane, flow) in own.iter_mut().enumerate() {
                            *flow += sweep.lanes[item][lane ^ (choice >> index & 1) as usize];
                        }
                    }
                }
                let [a, b] = lanes;
                let mixed = |lane: usize| a[lane] > EPSILON && b[lane] > EPSILON;
                let most = a[0].max(a[1]).max(b[0]).max(b[1]);
                !mixed(0) && !mixed(1) && most <= self.lane_rate + EPSILON
            })
            .fold(0, |ways, choice| ways | 1 << choice)
    }

    fn finish(&mut self, length: i32, at: Option<i32>) {
        let last = *self.visits.last().expect("a net has ports");
        let leave_dir = enter_dir(self.net).map(|dir| -dir);
        if self.net.to_outside && leave_dir.is_some_and(|dir| dir != last.dir) {
            return;
        }
        let leave = match (self.net.to_outside, last.dir == 1) {
            (true, true) => self.width - 1,
            (true, false) => 0,
            (false, true) => last.hi,
            (false, false) => last.lo,
        };
        let start = at.unwrap_or(if last.dir == 1 { last.lo } else { last.hi });
        let total = length + (leave - start).abs() + 1;
        if total >= self.worst() {
            return;
        }
        let mut route = Route {
            length: total,
            ..Default::default()
        };
        for visit in &self.visits {
            let from = route.pins.len() as u32;
            if !visit.bare() {
                route
                    .pins
                    .extend_from_slice(&self.list[visit.from as usize].pins);
            }
            route.visits.push(Visit {
                from,
                to: route.pins.len() as u32,
                ..*visit
            });
        }
        insert(&mut self.own, route, KEEP_PER_FACES);
    }

    fn extend(&mut self, load: Load, length: i32, at: Option<i32>) {
        if load.done == self.list.len() {
            return self.finish(length, at);
        }
        let last = self.visits.last().copied();
        for index in 0..self.list.len() {
            if self.used[index] {
                continue;
            }
            let sweep = Rc::clone(&self.list[index]);
            let jump = last.map_or(0, |last| (last.channel - sweep.channel).abs());
            if jump > MAX_STEP {
                continue;
            }
            for dir in [1, -1] {
                self.step(&sweep, index, dir, load, length, at, last, jump);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn step(
        &mut self,
        sweep: &Sweep,
        index: usize,
        dir: i32,
        load: Load,
        length: i32,
        at: Option<i32>,
        last: Option<Visit>,
        jump: i32,
    ) {
        let net = self.net;
        if last.is_none() && net.from_outside && enter_dir(net).is_some_and(|enter| enter != dir) {
            return;
        }
        let way = usize::from(dir != 1);
        let ways = load.ways & if way == 1 { WEST[index] } else { !WEST[index] };
        if ways == 0 {
            return;
        }
        // Whether all producers of the net are behind or in this pass.
        let dip = if load.made + sweep.producers < self.producers && !net.from_outside {
            &sweep.passing[way]
        } else {
            &sweep.dip[way]
        };
        let mut next_load = load;
        for (item, low) in dip.iter().enumerate().take(self.items) {
            if load.level[item] + low < -1e-4 {
                return;
            }
        }
        for item in 0..2 {
            next_load.level[item] += sweep.net[item];
        }
        next_load.ways = ways;
        let visit = Visit {
            channel: sweep.channel,
            dir,
            shift: 0,
            lo: sweep.lo,
            hi: sweep.hi,
            from: index as u32,
            to: index as u32 + 1,
        };
        let mut next = length;
        let mut enter = net
            .from_outside
            .then_some(if dir == 1 { 0 } else { self.width - 1 });
        let base = self.visits.len();
        if let Some(last) = last {
            if jump <= 1 && link_range(&last, &visit, self.width).is_none() {
                return;
            }
            let step = (sweep.channel - last.channel).signum();
            let mut channel = last.channel + step;
            while step != 0 && channel != sweep.channel {
                self.visits.push(Visit::crossing(channel));
                channel += step;
            }
            enter = at;
            let mut before = last;
            for place in base..=self.visits.len() {
                let entry = self.visits.get(place).copied().unwrap_or(visit);
                let Some(range) = link_range(&before, &entry, self.width) else {
                    self.visits.truncate(base);
                    return;
                };
                let leave = wish(&before, range, enter);
                let from = enter.unwrap_or(if before.dir == 1 {
                    before.lo
                } else {
                    before.hi
                });
                next += (leave - from).abs()
                    + if before.channel == entry.channel {
                        LINK
                    } else {
                        CROSSING
                    };
                enter = Some(leave);
                before = entry;
            }
        }
        if self.least(sweep, index, dir, next, enter) < self.worst() {
            self.visits.push(visit);
            self.used[index] = true;
            next_load.done += 1;
            next_load.made += sweep.producers;
            self.extend(next_load, next, enter);
            self.used[index] = false;
        }
        self.visits.truncate(base);
    }
}

fn clusters_of(problem: &Problem, net: usize, geometry: &Geometry) -> Vec<Cluster> {
    let mut clusters: Vec<Cluster> = Vec::new();
    for port in &problem.solids[net] {
        let placed = geometry.machines[port.machine];
        let kind = problem.kind(port.machine);
        let gap = geometry.row_heights[placed.row as usize] != kind.height;
        let (above, below) = (!gap || placed.dy == 0, !gap || placed.dy != 0);
        let flows = kind.solids[port.pin].flows;
        let second = port.out && flows[0] == 0.0;
        let found = clusters.iter().position(|other| {
            (other.row, other.out, other.second, other.above, other.below)
                == (placed.row, port.out, second, above, below)
        });
        let at = found.unwrap_or_else(|| {
            clusters.push(Cluster {
                row: placed.row,
                out: port.out,
                second,
                above,
                below,
                pins: Vec::new(),
            });
            clusters.len() - 1
        });
        clusters[at].pins.push(ClusterPin {
            machine: port.machine,
            x: placed.x,
            end: placed.x + kind.width - 1,
            flows,
        });
    }
    clusters
}

/// Channel with groups of ports as bit sets of clusters.
struct Group {
    channel: i32,
    top: usize,
    bottom: usize,
}

fn belt_paths(clusters: &[Cluster], net: &Net, width: i32, lane_rate: f64) -> Vec<Route> {
    let items = if net.paired { 2 } else { 1 };
    let mut sweeps: HashMap<u64, Rc<Sweep>, BuildHasherDefault<PairHasher>> = HashMap::default();
    // Choices of faces, those with fewer channels first.
    let below = |mask: usize, index: usize| mask >> index & 1 == 1;
    let channels_of = |mask: usize| {
        let mut seen: Vec<i32> = Vec::new();
        for (index, cluster) in clusters.iter().enumerate() {
            let channel = cluster.row + i32::from(below(mask, index));
            if !seen.contains(&channel) {
                seen.push(channel);
            }
        }
        seen.len()
    };
    let mut choices: Vec<(usize, usize)> = (0..1usize << clusters.len())
        .filter(|&mask| {
            clusters.iter().enumerate().all(|(index, cluster)| {
                if below(mask, index) {
                    cluster.below
                } else {
                    cluster.above
                }
            })
        })
        .map(|mask| (channels_of(mask), mask))
        .collect();
    choices.sort_unstable();
    let extents: Vec<(i32, i32)> = clusters
        .iter()
        .map(|cluster| {
            let lo = cluster.pins.iter().map(|pin| pin.x).min();
            let hi = cluster.pins.iter().map(|pin| pin.end).max();
            (lo.unwrap_or(0), hi.unwrap_or(0))
        })
        .collect();
    let mut paths: Vec<Route> = Vec::new();
    let mut orders = Orders {
        net,
        width,
        lane_rate,
        items,
        producers: clusters
            .iter()
            .filter(|cluster| cluster.out)
            .map(|cluster| cluster.pins.len())
            .sum(),
        list: Vec::new(),
        used: Vec::new(),
        visits: Vec::new(),
        own: Vec::new(),
        limit: i32::MAX,
    };
    for (_, mask) in choices {
        let mut groups: Vec<Group> = Vec::new();
        for (index, cluster) in clusters.iter().enumerate() {
            let channel = cluster.row + i32::from(below(mask, index));
            let at = groups
                .iter()
                .position(|group| group.channel == channel)
                .unwrap_or_else(|| {
                    groups.push(Group {
                        channel,
                        top: 0,
                        bottom: 0,
                    });
                    groups.len() - 1
                });
            if below(mask, index) {
                groups[at].top |= 1 << index;
            } else {
                groups[at].bottom |= 1 << index;
            }
        }
        if groups.len() > 4 {
            continue;
        }
        let mut sweep_for = |channel: i32, members: usize| {
            let key = (members * 4096 + (mask & members)) as u64;
            Rc::clone(sweeps.entry(key).or_insert_with(|| {
                let own: Vec<(bool, &Cluster)> = clusters
                    .iter()
                    .enumerate()
                    .filter(|(index, _)| members >> index & 1 == 1)
                    .map(|(index, cluster)| (below(mask, index), cluster))
                    .collect();
                Rc::new(sweep_of(channel, &own, items))
            }))
        };
        orders.limit = worst(&paths, KEEP_PATHS);
        let doubles = groups
            .iter()
            .filter(|group| group.top != 0 && group.bottom != 0)
            .count();
        // The same bound for the whole choice of faces: most of them need no sweeps at all.
        let span = |members: usize| {
            let own = (0..clusters.len()).filter(|index| members >> index & 1 == 1);
            let (lo, hi) = own.fold((i32::MAX, i32::MIN), |(lo, hi), index| {
                (lo.min(extents[index].0), hi.max(extents[index].1))
            });
            hi - lo + 2
        };
        let across: i32 = groups
            .iter()
            .map(|group| {
                let whole = span(group.top | group.bottom);
                CROSSING
                    + if group.top != 0 && group.bottom != 0 {
                        whole.min(span(group.top) + span(group.bottom) + LINK)
                    } else {
                        whole
                    }
            })
            .sum();
        if across - 1 - CROSSING >= orders.limit {
            continue;
        }
        // A channel with ports on both sides takes one pass or a pass at each row.
        for split in 0..1usize << doubles {
            orders.list.clear();
            let mut double = 0;
            for group in &groups {
                let both = group.top != 0 && group.bottom != 0;
                if both && split >> double & 1 == 1 {
                    let (top, bottom) = (
                        sweep_for(group.channel, group.top),
                        sweep_for(group.channel, group.bottom),
                    );
                    orders.list.extend([top, bottom]);
                } else {
                    let sweep = sweep_for(group.channel, group.top | group.bottom);
                    orders.list.push(sweep);
                }
                double += usize::from(both);
            }
            if orders.list.len() > MAX_SWEEPS {
                continue;
            }
            let ways = orders.fitting();
            if ways == 0 {
                continue;
            }
            orders.used.clear();
            orders.used.resize(orders.list.len(), false);
            let start = if net.from_outside { f64::INFINITY } else { 0.0 };
            let load = Load {
                level: [start; 2],
                done: 0,
                made: 0,
                ways,
            };
            orders.extend(load, 0, None);
        }
        for route in orders.own.drain(..) {
            insert(&mut paths, route, KEEP_PATHS);
        }
    }
    paths
}

/// Paths by net and places of its machines: neighbouring placements ask for the same ones.
#[derive(Default)]
pub struct PathCache {
    known: HashMap<Vec<i32>, Rc<Vec<Route>>, BuildHasherDefault<PairHasher>>,
    key: Vec<i32>,
}

impl PathCache {
    pub fn paths(&mut self, problem: &Problem, net: usize, geometry: &Geometry) -> Rc<Vec<Route>> {
        self.key.clear();
        self.key.extend([net as i32, geometry.width]);
        for port in &problem.solids[net] {
            let placed = geometry.machines[port.machine];
            let height = geometry.row_heights[placed.row as usize];
            self.key.extend([placed.row, placed.x, placed.dy, height]);
        }
        if let Some(known) = self.known.get(&self.key) {
            return Rc::clone(known);
        }
        let clusters = clusters_of(problem, net, geometry);
        let paths = if clusters.is_empty() || clusters.len() > MAX_CLUSTERS {
            Vec::new()
        } else {
            belt_paths(
                &clusters,
                &problem.nets[net],
                geometry.width,
                problem.lane_rate,
            )
        };
        let paths = Rc::new(paths);
        if self.known.len() >= MAX_CACHED {
            self.known.clear();
        }
        self.known.insert(self.key.clone(), Rc::clone(&paths));
        paths
    }
}
