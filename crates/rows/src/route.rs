//! Nets as channel segments (`RowRouter.beltNet`, `fluidNet`) and the exact channels of a whole layout
//! (`RowRouter.assemble`), `packages/engine/src/rows/route.ts`.

use crate::bands::BeaconPlacer;
use crate::channel::{ArmPin, ChannelSolver, Link, PairHasher, Segment, Stub, Verdict};
use crate::geometry::Geometry;
use crate::paths::{link_range, wish, PortRef, Route};
use crate::problem::{Problem, Side};
use std::cell::Cell;
use std::collections::HashMap;
use std::hash::BuildHasherDefault;

/// Largest track count of a channel during the search (`maxTracks`).
const MAX_TRACKS: i32 = 9;
/// Node limit of one channel; a channel stopped by it counts as unsolvable.
const NODE_LIMIT: f64 = 400.0;
/// No leak.
pub const NO_LEAK: i32 = i32::MIN;
const NO_ID: u32 = u32::MAX;

/// Reach of a belt end or a pipe: how a segment is joined to its neighbours.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    None,
    Edge,
    Up,
    Down,
    Link,
}

/// What a vertical exit leads to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Foot {
    /// Crossing under the row into the next channel.
    Crossing,
    /// Fluid port of a machine shorter than its row: the pipe goes on underground.
    Deep,
    /// Fluid port right at the row.
    Port,
}

#[derive(Clone, Copy, Debug)]
pub struct Exit {
    pub x: i32,
    pub top: bool,
    pub max_depth: i32,
    pub foot: Foot,
}

/// Segment of a net in a channel; lists are ranges in the buffers of `Routed`.
#[derive(Clone, Debug)]
pub struct Seg {
    pub channel: i32,
    pub dir: i32,
    pub a: i32,
    pub b: i32,
    pub leak: i32,
    pub entry: End,
    pub exit: End,
    pub ports: (u32, u32),
    pub joints: (u32, u32),
    pub exits: (u32, u32),
    /// Number in the channel solver, once known.
    id: Cell<u32>,
}

/// Net with its segments; buffers are kept between evaluations.
#[derive(Clone, Debug, Default)]
pub struct Routed {
    pub segs: Vec<Seg>,
    pub ports: Vec<PortRef>,
    pub joints: Vec<i32>,
    pub exits: Vec<Exit>,
}

impl Routed {
    pub fn clear(&mut self) {
        self.segs.clear();
        self.ports.clear();
        self.joints.clear();
        self.exits.clear();
    }

    #[inline]
    pub fn ports_of(&self, seg: &Seg) -> &[PortRef] {
        &self.ports[seg.ports.0 as usize..seg.ports.1 as usize]
    }

    #[inline]
    pub fn joints_of(&self, seg: &Seg) -> &[i32] {
        &self.joints[seg.joints.0 as usize..seg.joints.1 as usize]
    }

    #[inline]
    pub fn exits_of(&self, seg: &Seg) -> &[Exit] {
        &self.exits[seg.exits.0 as usize..seg.exits.1 as usize]
    }

    /// Crossings under rows: `(row, x)`.
    pub fn crossings(&self) -> impl Iterator<Item = (usize, i32)> + '_ {
        self.segs.iter().flat_map(move |seg| {
            self.exits_of(seg)
                .iter()
                .filter(|exit| !exit.top && exit.foot == Foot::Crossing)
                .map(move |exit| (seg.channel as usize, exit.x))
        })
    }

    /// Whether any segment goes under a row.
    pub fn crosses(&self) -> bool {
        self.exits.iter().any(|exit| exit.foot == Foot::Crossing)
    }

    /// Segments were numbered by a solver that is gone.
    pub fn forget_ids(&self) {
        for seg in &self.segs {
            seg.id.set(NO_ID);
        }
    }
}

/// Columns of rows taken by crossings, belts and pipes apart.
#[derive(Debug, Default)]
pub struct Columns {
    /// `(2 * row + fluid) * words`.
    taken: Vec<u64>,
    words: usize,
}

impl Columns {
    pub fn reset(&mut self, geometry: &Geometry) {
        self.words = geometry.words;
        self.taken.clear();
        self.taken
            .resize(2 * geometry.row_heights.len() * self.words, 0);
    }

    #[inline]
    fn place(&self, row: usize, x: i32, fluid: bool) -> (usize, u64) {
        (
            (2 * row + usize::from(fluid)) * self.words + (x as usize >> 6),
            1 << (x & 63),
        )
    }

    pub fn take(&mut self, row: usize, x: i32, fluid: bool) {
        let (word, bit) = self.place(row, x, fluid);
        self.taken[word] |= bit;
    }

    pub fn release(&mut self, row: usize, x: i32, fluid: bool) {
        let (word, bit) = self.place(row, x, fluid);
        self.taken[word] &= !bit;
    }

    /// Free column nearest to `want` within `[low, high]`; `shift` skips that many nearer ones while there are others.
    #[allow(clippy::too_many_arguments)]
    pub fn pick(
        &mut self,
        geometry: &Geometry,
        row: usize,
        (low, high): (i32, i32),
        want: i32,
        fluid: bool,
        shift: i32,
    ) -> Option<i32> {
        let mut found = None;
        let mut left = shift;
        'near: for step in 0..=high - low {
            for x in [want - step, want + step] {
                if x >= low && x <= high && geometry.is_free(row, x) {
                    let (word, bit) = self.place(row, x, fluid);
                    if self.taken[word] & bit == 0 {
                        found = Some(x);
                        if left <= 0 {
                            break 'near;
                        }
                        left -= 1;
                    }
                }
                if step == 0 {
                    break;
                }
            }
        }
        if let Some(x) = found {
            self.take(row, x, fluid);
        }
        found
    }
}

/// Belt along a path. `false`: a crossing has no free column (then nothing stays taken).
pub fn belt_net(
    problem: &Problem,
    net: usize,
    route: &Route,
    geometry: &Geometry,
    columns: &mut Columns,
    out: &mut Routed,
) -> bool {
    out.clear();
    out.ports.extend_from_slice(&route.pins);
    let (from_outside, to_outside) = (problem.nets[net].from_outside, problem.nets[net].to_outside);
    let visits = &route.visits;
    let mut at = from_outside.then(|| {
        if visits[0].dir == 1 {
            0
        } else {
            geometry.width - 1
        }
    });
    let mut entry = if from_outside { End::Edge } else { End::None };
    for (index, visit) in visits.iter().enumerate() {
        let start = at.unwrap_or(if visit.dir == 1 { visit.lo } else { visit.hi });
        let mut end = if visit.dir == 1 { visit.hi } else { visit.lo };
        let mut exit = if to_outside { End::Edge } else { End::None };
        let mut row = 0;
        if let Some(next) = visits.get(index + 1) {
            let range = link_range(visit, next, geometry.width)
                .expect("the path was checked for room between visits");
            let want = wish(visit, range, at);
            if next.channel == visit.channel {
                end = want;
                exit = End::Link;
            } else {
                row = visit.channel.min(next.channel) as usize;
                let Some(x) = columns.pick(geometry, row, range, want, false, visit.shift) else {
                    for (row, x) in out.crossings() {
                        columns.release(row, x, false);
                    }
                    // Crossings upwards are held by the channel below, which has no segment yet.
                    release_upward(out, columns);
                    return false;
                };
                end = x;
                exit = if next.channel > visit.channel {
                    End::Down
                } else {
                    End::Up
                };
            }
        } else if to_outside {
            end = if visit.dir == 1 {
                geometry.width - 1
            } else {
                0
            };
        }
        let dir = if !visit.bare() || end >= start {
            visit.dir
        } else {
            -1
        };
        let first = out.exits.len() as u32;
        let limit = |row: usize| problem.belt_reach - geometry.row_heights[row];
        if matches!(entry, End::Up | End::Down) {
            let down = entry == End::Down;
            out.exits.push(Exit {
                x: start,
                top: down,
                max_depth: limit(visit.channel as usize - usize::from(down)),
                foot: Foot::Crossing,
            });
        }
        if matches!(exit, End::Up | End::Down) {
            out.exits.push(Exit {
                x: end,
                top: exit == End::Up,
                max_depth: limit(row),
                foot: Foot::Crossing,
            });
        }
        out.segs.push(Seg {
            channel: visit.channel,
            dir,
            a: start.min(end),
            b: start.max(end),
            leak: if exit == End::None {
                end + visit.dir
            } else {
                NO_LEAK
            },
            entry,
            exit,
            ports: (visit.from, visit.to),
            joints: (0, 0),
            exits: (first, out.exits.len() as u32),
            id: Cell::new(NO_ID),
        });
        at = Some(end);
        entry = if exit == End::Edge { End::None } else { exit };
    }
    true
}

/// Crossings from a channel to the one above it whose upper segment was not built.
fn release_upward(out: &Routed, columns: &mut Columns) {
    if let Some(last) = out.segs.last() {
        if last.exit == End::Up {
            let x = out.exits_of(last).last().expect("an exit upwards").x;
            columns.release(last.channel as usize - 1, x, false);
        }
    }
}

struct Entry {
    channel: i32,
    east: bool,
    length: i32,
}

/// Port of a fluid net: channel, column, face of the channel, depth limit, whether it is right at the row.
struct FluidPort {
    channel: i32,
    x: i32,
    top: bool,
    max_depth: i32,
    foot: Foot,
}

/// Buffers of `fluid_net`.
#[derive(Default)]
pub struct FluidScratch {
    ports: Vec<FluidPort>,
    /// Row (from the first channel) -> column of the crossing.
    crossings: Vec<i32>,
    entries: Vec<Entry>,
}

/// Which pins of a net a pipe takes and where it enters.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PipeChoice {
    /// Entrance from outside.
    pub option: i32,
    /// Row -> which free column, by distance, takes the crossing.
    pub shifts: Vec<i32>,
}

/// Pipe as a tree: one track with branches in every channel and one crossing between channels.
#[allow(clippy::too_many_arguments)]
pub fn fluid_net(
    problem: &Problem,
    net: usize,
    option: i32,
    shifts: &[i32],
    flipped: &[bool],
    geometry: &Geometry,
    columns: &mut Columns,
    scratch: &mut FluidScratch,
    out: &mut Routed,
) -> bool {
    out.clear();
    let spec = &problem.nets[net];
    let outside = spec.from_outside || spec.to_outside;
    if !outside && option > 0 {
        return false;
    }
    let FluidScratch {
        ports,
        crossings,
        entries,
    } = scratch;
    ports.clear();
    let (mut low, mut high) = (i32::MAX, i32::MIN);
    for &(machine, index) in &problem.fluids[net] {
        let kind = problem.kind(machine);
        let (dx, bottom) = kind.fluid_at(&kind.fluids[index], flipped[machine]);
        let placed = geometry.machines[machine];
        let channel = placed.row + i32::from(bottom);
        let spare = if bottom {
            geometry.row_heights[placed.row as usize] - kind.height - placed.dy
        } else {
            placed.dy
        };
        ports.push(FluidPort {
            channel,
            x: placed.x + dx,
            top: bottom,
            max_depth: problem.pipe_reach - 1 - spare,
            foot: if spare == 0 { Foot::Port } else { Foot::Deep },
        });
        low = low.min(channel);
        high = high.max(channel);
    }
    let own_hull = |channel: i32| {
        ports.iter().filter(|port| port.channel == channel).fold(
            None,
            |hull: Option<(i32, i32)>, port| {
                Some(hull.map_or((port.x, port.x), |(lo, hi)| {
                    (lo.min(port.x), hi.max(port.x))
                }))
            },
        )
    };
    // The entrance goes to the edge of the channel with the shortest way; options are other channels or the other side.
    entries.clear();
    if outside {
        for channel in low..=high {
            if let Some((lo, hi)) = own_hull(channel) {
                for (east, length) in [(false, lo), (true, geometry.width - 1 - hi)] {
                    if spec.side.is_none_or(|side| (side == Side::East) == east) {
                        entries.push(Entry {
                            channel,
                            east,
                            length,
                        });
                    }
                }
            }
        }
        entries.sort_by_key(|entry| (entry.length, entry.channel, entry.east));
        if option as usize >= entries.len() {
            return false;
        }
    }
    crossings.clear();
    for row in low..high {
        // The crossing into this channel is one of its joints.
        let mut above = own_hull(row);
        if let Some(&x) = crossings.last() {
            above = Some(above.map_or((x, x), |(lo, hi)| (lo.min(x), hi.max(x))));
        }
        let above = above.expect("a channel of a pipe has joints");
        let below = own_hull(row + 1).unwrap_or(above);
        let middle = (above.0.max(below.0) + above.1.min(below.1) + 1).div_euclid(2);
        let want = above
            .0
            .max(above.1.min(middle))
            .clamp(0, geometry.width - 1);
        let shift = shifts.get(row as usize).copied().unwrap_or(0);
        let range = (0, geometry.width - 1);
        let Some(x) = columns.pick(geometry, row as usize, range, want, true, shift) else {
            for (at, &x) in crossings.iter().enumerate() {
                columns.release(low as usize + at, x, true);
            }
            return false;
        };
        crossings.push(x);
    }
    let entry = entries.get(option as usize);
    for channel in low..=high {
        let first_exit = out.exits.len() as u32;
        let first_joint = out.joints.len();
        for port in ports.iter().filter(|port| port.channel == channel) {
            out.joints.push(port.x);
            out.exits.push(Exit {
                x: port.x,
                top: port.top,
                max_depth: port.max_depth,
                foot: port.foot,
            });
        }
        for (row, top) in [(channel - 1, true), (channel, false)] {
            if row < low || row >= high {
                continue;
            }
            let x = crossings[(row - low) as usize];
            out.joints.push(x);
            out.exits.push(Exit {
                x,
                top,
                max_depth: problem.pipe_reach - 1 - geometry.row_heights[row as usize],
                foot: Foot::Crossing,
            });
        }
        let edge = entry
            .filter(|entry| entry.channel == channel)
            .map(|entry| entry.east);
        if let Some(east) = edge {
            out.joints.push(if east { geometry.width - 1 } else { 0 });
        }
        out.joints[first_joint..].sort_unstable();
        let mut kept = first_joint;
        for at in first_joint..out.joints.len() {
            if at == first_joint || out.joints[at] != out.joints[kept - 1] {
                out.joints[kept] = out.joints[at];
                kept += 1;
            }
        }
        out.joints.truncate(kept);
        let end = |side: bool| {
            if edge == Some(side) {
                End::Edge
            } else {
                End::None
            }
        };
        out.segs.push(Seg {
            channel,
            dir: 1,
            a: out.joints[first_joint],
            b: out.joints[kept - 1],
            leak: NO_LEAK,
            entry: end(false),
            exit: end(true),
            ports: (0, 0),
            joints: (first_joint as u32, kept as u32),
            exits: (first_exit, out.exits.len() as u32),
            id: Cell::new(NO_ID),
        });
    }
    true
}

/// Nets of one layout: for every net, the buffer that holds it. `Layout::net` hides whether it was kept or rebuilt.
pub trait Layout {
    fn net(&self, net: usize) -> Option<&Routed>;
}

impl Layout for Vec<Option<Routed>> {
    fn net(&self, net: usize) -> Option<&Routed> {
        self[net].as_ref()
    }
}

/// Channel of an assembled layout.
#[derive(Clone, Debug, Default)]
pub struct Channel {
    /// Net and index of its segment, top net first.
    pub segs: Vec<(u32, u32)>,
    pub links: Vec<Link>,
    pub tracks: i32,
    pub solved: bool,
    /// Track of every segment, 1-based.
    pub track: Vec<i32>,
    ids: Vec<u32>,
}

/// Layout with solved channels (`Routing`).
#[derive(Clone, Debug, Default)]
pub struct Assembly {
    pub channels: Vec<Channel>,
    pub blocked: Vec<usize>,
    pub routed: usize,
    pub width: i32,
    pub height: i32,
    pub length: i32,
    pub cost: f64,
    pub feasible: bool,
    /// All beacons of a layout with rows of beacons, `(row, x)`, and how many the machines lack (`bands.rs`).
    pub beacons: Vec<(i32, i32)>,
    pub short: i32,
}

type Hashed<T> = HashMap<u64, T, BuildHasherDefault<PairHasher>>;

#[inline]
fn mix(hash: u64, word: u64) -> u64 {
    (hash.rotate_left(5) ^ word).wrapping_mul(0x517c_c1b7_2722_0a95)
}

/// Number of an arena entry by hash; entries with the same hash form a chain.
#[derive(Default)]
struct Index {
    heads: Hashed<u32>,
    next: Vec<u32>,
}

impl Index {
    fn clear(&mut self) {
        self.heads.clear();
        self.next.clear();
    }

    fn find(&self, hash: u64, same: impl Fn(u32) -> bool) -> Option<u32> {
        let mut at = *self.heads.get(&hash)?;
        while at != NO_ID {
            if same(at) {
                return Some(at);
            }
            at = self.next[at as usize];
        }
        None
    }

    fn insert(&mut self, hash: u64) -> u32 {
        let id = self.next.len() as u32;
        let head = self.heads.insert(hash, id).unwrap_or(NO_ID);
        self.next.push(head);
        id
    }
}

/// Channel problems already answered: `ids`, `links` and tracks lie one after another in `words`.
#[derive(Default)]
struct Answers {
    index: Index,
    entries: Vec<Answer>,
    words: Vec<i32>,
}

#[derive(Clone, Copy)]
struct Answer {
    start: u32,
    ids: u16,
    links: u16,
    /// Track count, or one of `UNSOLVABLE`, `ABANDONED`, `ABOVE - most`.
    tracks: i32,
}

impl Answers {
    fn clear(&mut self) {
        self.index.clear();
        self.entries.clear();
        self.words.clear();
    }

    fn hash(ids: &[u32], links: &[Link]) -> u64 {
        let hash = ids
            .iter()
            .fold(ids.len() as u64, |hash, &id| mix(hash, u64::from(id)));
        links.iter().fold(hash, |hash, link| {
            mix(hash, (link.x as u64) << 32 | link.from as u64)
        })
    }

    fn same(&self, at: u32, ids: &[u32], links: &[Link]) -> bool {
        let entry = &self.entries[at as usize];
        if entry.ids as usize != ids.len() || entry.links as usize != links.len() {
            return false;
        }
        let words = &self.words[entry.start as usize..];
        ids.iter().zip(words).all(|(&id, &word)| id as i32 == word)
            && links
                .iter()
                .zip(words[ids.len()..].as_chunks::<2>().0)
                .all(|(link, word)| [link.x, link.from] == *word)
    }

    fn find(&self, hash: u64, ids: &[u32], links: &[Link]) -> Option<Answer> {
        self.index
            .find(hash, |at| self.same(at, ids, links))
            .map(|at| self.entries[at as usize])
    }

    fn insert(&mut self, hash: u64, ids: &[u32], links: &[Link], tracks: i32, track: &[i32]) {
        let start = self.words.len() as u32;
        self.words.extend(ids.iter().map(|&id| id as i32));
        for link in links {
            self.words.extend([link.x, link.from]);
        }
        self.words.extend_from_slice(track);
        self.entries.push(Answer {
            start,
            ids: ids.len() as u16,
            links: links.len() as u16,
            tracks,
        });
        self.index.insert(hash);
    }

    fn track(&self, answer: &Answer) -> &[i32] {
        let from = answer.start as usize + answer.ids as usize + 2 * answer.links as usize;
        &self.words[from..from + answer.ids as usize]
    }
}

/// Price of a beacon a machine lacks, tracks; in a row with beacons of its own a needless one costs more.
const SHORT_TRACKS: f64 = 1.5;
const INLINE_SHORT_TRACKS: f64 = 4.0;
const MAX_ANSWERS: usize = 1 << 17;
/// Segments held in memory.
const MAX_SEGMENTS: usize = 1 << 15;
/// Answers without tracks: a proof that there are none, the node limit, and (from `ABOVE` down) none up to `most`.
const UNSOLVABLE: i32 = -1;
const ABANDONED: i32 = -2;
const ABOVE: i32 = -10;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Found {
    Solved(i32),
    Unsolvable,
    /// More tracks than the caller takes.
    Above,
}

/// Exact channels with their memory. The memory never changes an answer.
pub struct Channels {
    solver: ChannelSolver,
    segments: Index,
    answers: Answers,
    /// Price of an unsolvable channel by its segments.
    shortfalls: Answers,
    /// Price of a segment without a place and of a net without a path, tracks.
    dropped: i32,
    absent: i32,
    /// Width of the stack the workshop goes to: a narrower layout costs as much (its height by this width).
    pub span: i32,
    /// Bumped when segment numbers become invalid.
    pub generation: u32,
    /// Channel problems solved, without repeats from memory.
    pub solved: u64,
    /// Of them stopped by the node limit.
    pub abandoned: u64,
    exits: Vec<Exit>,
    spent: Vec<(u32, i32, i32)>,
    spent_next: Vec<(u32, i32, i32)>,
    track: Vec<i32>,
    kept: Vec<u32>,
    /// Least heights of channels of the current layout.
    least: Vec<i32>,
    /// Top tiles of rows, for rows of beacons.
    row_y: Vec<i32>,
    beacons: BeaconPlacer,
}

impl Channels {
    pub fn new(problem: &Problem, dropped: i32, absent: i32) -> Channels {
        Channels {
            solver: ChannelSolver::with_pipe_reach(problem.pipe_reach),
            segments: Index::default(),
            answers: Answers::default(),
            shortfalls: Answers::default(),
            dropped,
            absent,
            span: 0,
            generation: 0,
            solved: 0,
            abandoned: 0,
            exits: Vec::new(),
            spent: Vec::new(),
            spent_next: Vec::new(),
            track: Vec::new(),
            kept: Vec::new(),
            least: Vec::new(),
            row_y: Vec::new(),
            beacons: BeaconPlacer::default(),
        }
    }

    /// Before a layout: drops the memory when it is full. Numbers kept in `Routed` are then stale (`generation`).
    pub fn prepare(&mut self) {
        if self.solver.len() >= MAX_SEGMENTS {
            self.solver.clear();
            self.segments.clear();
            self.answers.clear();
            self.shortfalls.clear();
            self.generation += 1;
        }
    }

    /// Other prices of a segment without a place and of a net without a path; solved channels stay in the memory.
    pub fn set_prices(&mut self, dropped: i32, absent: i32) {
        self.dropped = dropped;
        self.absent = absent;
        self.shortfalls.clear();
    }

    /// Number of a segment with the given exits (their depth may be reduced by the channel above).
    #[allow(clippy::too_many_arguments)]
    fn intern(
        &mut self,
        problem: &Problem,
        geometry: &Geometry,
        flipped: &[bool],
        net: usize,
        routed: &Routed,
        seg: &Seg,
        exits: &[Exit],
    ) -> u32 {
        let (ports, joints) = (routed.ports_of(seg), routed.joints_of(seg));
        let free = |&(machine, top): &PortRef| {
            problem
                .kind(machine as usize)
                .free(top, flipped[machine as usize])
        };
        let mut hash = mix(net as u64, (seg.a as u64) << 32 | seg.b as u64);
        hash = mix(hash, seg.leak as u64);
        for &joint in joints {
            hash = mix(hash, joint as u64);
        }
        for port in ports {
            let x = geometry.machines[port.0 as usize].x as u64;
            hash = mix(
                hash,
                x << 32 | u64::from(port.0) << 8 | (free(port) as u64) << 1 | u64::from(port.1),
            );
        }
        for exit in exits {
            let foot = u64::from(exit.foot == Foot::Port) << 1 | u64::from(exit.top);
            hash = mix(
                hash,
                (exit.x as u64) << 32 | u64::from(exit.max_depth as u16) << 2 | foot,
            );
        }
        let solver = &self.solver;
        let found =
            self.segments.find(hash, |at| {
                let known = solver.segment(at);
                known.net == net as i32
                    && (known.a, known.b) == (seg.a, seg.b)
                    && known.leak.unwrap_or(NO_LEAK) == seg.leak
                    && known.joints == joints
                    && known.arms.len() == ports.len()
                    && known.stubs.len() == exits.len()
                    && known.arms.iter().zip(&known.keep).zip(ports).all(
                        |((arm, &(lo, _)), port)| {
                            (arm.machine, arm.top, arm.free, lo)
                                == (
                                    port.0 as i32,
                                    port.1,
                                    free(port),
                                    geometry.machines[port.0 as usize].x,
                                )
                        },
                    )
                    && known.stubs.iter().zip(exits).all(|(stub, exit)| {
                        (stub.x, stub.top, stub.max_depth, stub.pin)
                            == (exit.x, exit.top, exit.max_depth, exit.foot == Foot::Port)
                    })
            });
        if let Some(id) = found {
            return id;
        }
        let fluid = problem.nets[net].fluid;
        let segment = Segment {
            net: net as i32,
            fluid,
            a: seg.a,
            b: seg.b,
            leak: (seg.leak != NO_LEAK).then_some(seg.leak),
            joints: joints.to_vec(),
            arms: ports
                .iter()
                .map(|port| {
                    let pin = problem.pin_of(port.0 as usize, net);
                    ArmPin {
                        machine: port.0 as i32,
                        top: port.1,
                        near: pin.near.count,
                        far: pin.far.count,
                        free: free(port),
                    }
                })
                .collect(),
            keep: ports
                .iter()
                .map(|&(machine, _)| {
                    let x = geometry.machines[machine as usize].x;
                    (x, x + problem.kind(machine as usize).width - 1)
                })
                .collect(),
            reach: if fluid { 0 } else { problem.belt_reach + 1 },
            stubs: exits
                .iter()
                .map(|exit| Stub {
                    x: exit.x,
                    top: exit.top,
                    max_depth: exit.max_depth,
                    pin: exit.foot == Foot::Port,
                })
                .collect(),
        };
        let id = self.solver.add(segment);
        let numbered = self.segments.insert(hash);
        debug_assert_eq!(id, numbered);
        id
    }

    /// One channel problem; tracks of the segments go to `self.track`. Above `most` tracks the search stops: the
    /// caller drops such a layout.
    fn solve(&mut self, ids: &[u32], links: &[Link], most: i32) -> Found {
        self.track.clear();
        if ids.is_empty() {
            return Found::Solved(0);
        }
        let hash = Answers::hash(ids, links);
        if let Some(answer) = self.answers.find(hash, ids, links) {
            match answer.tracks {
                tracks if tracks >= 0 => {
                    self.track.extend_from_slice(self.answers.track(&answer));
                    return Found::Solved(tracks);
                }
                UNSOLVABLE | ABANDONED => return Found::Unsolvable,
                above if ABOVE - above >= most => return Found::Above,
                _ => {}
            }
        }
        self.solved += 1;
        let most = most.min(MAX_TRACKS);
        let (found, tracks) = match self.solver.tracks(ids, links, most, NODE_LIMIT) {
            Verdict::Solved(tracks) => {
                self.track.extend_from_slice(self.solver.chosen());
                (Found::Solved(tracks), tracks)
            }
            Verdict::Limit => {
                self.abandoned += 1;
                (Found::Unsolvable, ABANDONED)
            }
            Verdict::Unsolvable if most < MAX_TRACKS => (Found::Above, ABOVE - most),
            Verdict::Unsolvable => (Found::Unsolvable, UNSOLVABLE),
        };
        if self.answers.entries.len() >= MAX_ANSWERS {
            self.answers.clear();
        }
        self.answers.insert(hash, ids, links, tracks, &self.track);
        found
    }

    /// Least price of a channel, tracks, from belts over one column and from the memory. It holds for the same
    /// segments with shorter crossings too.
    fn least(&self, ids: &[u32], links: &[Link]) -> i32 {
        if ids.is_empty() {
            return 0;
        }
        let density = self.solver.density(ids);
        let unsolvable = self.least_shortfall(density);
        let hash = Answers::hash(ids, links);
        match self.answers.find(hash, ids, links) {
            Some(answer) if answer.tracks >= 0 => answer.tracks.min(unsolvable),
            Some(answer) if answer.tracks == UNSOLVABLE => unsolvable,
            Some(answer) if answer.tracks < ABOVE => {
                (ABOVE - answer.tracks + 1).max(density).min(unsolvable)
            }
            _ => density,
        }
    }

    /// An unsolvable channel loses at least one segment for a fine.
    fn least_shortfall(&self, density: i32) -> i32 {
        (density - 1).max(1) + self.dropped
    }

    /// Price of an unsolvable channel: tracks of its largest solvable part and a fine for every other segment. `None`:
    /// it is above `most`.
    fn shortfall(&mut self, ids: &[u32], most: i32) -> Option<i32> {
        let hash = Answers::hash(ids, &[]);
        if let Some(answer) = self.shortfalls.find(hash, ids, &[]) {
            return Some(answer.tracks);
        }
        let mut kept = std::mem::take(&mut self.kept);
        kept.clear();
        let mut tracks = 1;
        for (index, &id) in ids.iter().enumerate() {
            // Another segment never makes the solved part lower.
            let dropped = (index - kept.len()) as i32;
            if tracks + self.dropped * dropped.max(1) > most {
                self.kept = kept;
                return None;
            }
            kept.push(id);
            match self.solve(&kept, &[], MAX_TRACKS) {
                Found::Solved(found) => tracks = found,
                _ => {
                    kept.pop();
                }
            }
        }
        let dropped = (ids.len() - kept.len()) as i32;
        self.kept = kept;
        let price = tracks + self.dropped * dropped.max(1);
        if self.shortfalls.entries.len() >= MAX_ANSWERS {
            self.shortfalls.clear();
        }
        self.shortfalls.insert(hash, ids, &[], price, &[]);
        Some(price)
    }

    /// Channel problems of the whole layout. `false`: the cost is above `limit`, and `out` holds nothing useful.
    /// `penalty` is the price of flaws of the paths, tracks; a layout with it is not feasible.
    #[allow(clippy::too_many_arguments)]
    pub fn assemble(
        &mut self,
        problem: &Problem,
        geometry: &Geometry,
        flipped: &[bool],
        nets: &impl Layout,
        missing: i32,
        penalty: i32,
        limit: f64,
        out: &mut Assembly,
    ) -> bool {
        let rows = geometry.row_heights.len();
        let width = f64::from(geometry.width.max(self.span));
        let absent = f64::from(missing * self.absent + penalty) * width;
        out.channels.resize_with(rows + 1, Channel::default);
        for channel in &mut out.channels {
            channel.segs.clear();
            channel.links.clear();
            channel.ids.clear();
        }
        out.blocked.clear();
        out.routed = 0;
        out.width = geometry.width;
        let mut length = 0;
        for net in 0..problem.nets.len() {
            let Some(routed) = nets.net(net) else {
                continue;
            };
            out.routed += 1;
            for (index, seg) in routed.segs.iter().enumerate() {
                let channel = &mut out.channels[seg.channel as usize];
                if seg.exit == End::Link {
                    // The next segment of this channel stands right after this one.
                    let at = channel.segs.len() as i32;
                    channel.links.push(Link {
                        x: if seg.dir == 1 { seg.b } else { seg.a },
                        from: at,
                        to: at + 1,
                    });
                }
                channel.segs.push((net as u32, index as u32));
                length += seg.b - seg.a + 1;
            }
        }
        let cost_of = |height: i32| width * f64::from(height) + 0.15 * f64::from(length) + absent;
        let high = |at: usize, empty: bool, tracks| geometry.channel_height(at, !empty, tracks);
        // Least height of everything below the solved channels.
        let mut rest = geometry.row_heights.iter().sum::<i32>();
        let mut least = std::mem::take(&mut self.least);
        least.clear();
        for (at, channel) in out.channels.iter_mut().enumerate() {
            for &(net, index) in &channel.segs {
                let routed = nets.net(net as usize).expect("listed above");
                let seg = &routed.segs[index as usize];
                if seg.id.get() == NO_ID {
                    let own = routed.exits_of(seg);
                    let net = net as usize;
                    let id = self.intern(problem, geometry, flipped, net, routed, seg, own);
                    seg.id.set(id);
                }
                channel.ids.push(seg.id.get());
            }
            let tracks = self.least(&channel.ids, &channel.links);
            least.push(high(at, channel.segs.is_empty(), tracks));
            rest += least[at];
        }
        let mut height = 0;
        self.row_y.clear();
        self.spent.clear();
        for at in 0..=rows {
            if cost_of(height + rest) > limit {
                self.least = least;
                return false;
            }
            rest -= least[at];
            // Most tracks this channel may take; one more covers the rounding.
            let spare = (limit - cost_of(height + rest + high(at, false, 1) - 1)) / width;
            // The bound only keeps the number whole: repairing makes one dropped segment cost hundreds of tracks.
            let most = spare.min(1e8) as i32 + 1;
            let mut channel = std::mem::take(&mut out.channels[at]);
            for (&(net, index), id) in channel.segs.iter().zip(&mut channel.ids) {
                if self.spent.is_empty() {
                    break;
                }
                let routed = nets.net(net as usize).expect("listed above");
                let seg = &routed.segs[index as usize];
                let own = routed.exits_of(seg);
                // An underground pair under a row shares its length between both channels.
                let spent = &self.spent;
                let used = |exit: &Exit| {
                    if !exit.top || exit.foot != Foot::Crossing {
                        return 0;
                    }
                    spent
                        .iter()
                        .rfind(|&&(other, x, _)| other == net && x == exit.x)
                        .map_or(0, |&(.., depth)| depth)
                };
                if own.iter().any(|exit| used(exit) != 0) {
                    let mut exits = std::mem::take(&mut self.exits);
                    exits.clear();
                    exits.extend(own.iter().map(|exit| Exit {
                        max_depth: exit.max_depth - used(exit),
                        ..*exit
                    }));
                    let net = net as usize;
                    *id = self.intern(problem, geometry, flipped, net, routed, seg, &exits);
                    self.exits = exits;
                }
            }
            // A channel with more tracks may still be an unsolvable one with a lower price.
            let fine = self.least_shortfall(self.solver.density(&channel.ids));
            let deepest = if fine > most { most } else { MAX_TRACKS };
            let found = self.solve(&channel.ids, &channel.links, deepest);
            channel.solved = matches!(found, Found::Solved(_));
            channel.track.clear();
            self.spent_next.clear();
            let tracks = match found {
                Found::Solved(tracks) => Some(tracks),
                Found::Above => None,
                Found::Unsolvable => self.shortfall(&channel.ids, most),
            };
            let Some(tracks) = tracks else {
                out.channels[at] = channel;
                self.least = least;
                return false;
            };
            channel.tracks = tracks;
            if channel.solved {
                channel.track.extend_from_slice(&self.track);
                for (&(net, index), track) in channel.segs.iter().zip(&channel.track) {
                    let routed = nets.net(net as usize).expect("listed above");
                    for exit in routed.exits_of(&routed.segs[index as usize]) {
                        if !exit.top && exit.foot == Foot::Crossing && tracks > *track {
                            self.spent_next.push((net, exit.x, tracks - track));
                        }
                    }
                }
            } else {
                out.blocked.push(at);
                channel.track.resize(channel.segs.len(), 1);
            }
            std::mem::swap(&mut self.spent, &mut self.spent_next);
            height += high(at, channel.segs.is_empty(), channel.tracks);
            if at < rows {
                self.row_y.push(height);
                height += geometry.row_heights[at];
                rest -= geometry.row_heights[at];
            }
            out.channels[at] = channel;
        }
        self.least = least;
        out.cost = cost_of(height);
        out.height = height;
        out.length = length;
        out.short = 0;
        if let Some(bands) = problem.beacon_rows {
            if out.cost > limit {
                return false;
            }
            let crossings = (0..problem.nets.len())
                .filter_map(|net| nets.net(net))
                .flat_map(Routed::crossings);
            out.short =
                self.beacons
                    .place(problem, geometry, &self.row_y, crossings, &mut out.beacons);
            let price = if bands.inline {
                INLINE_SHORT_TRACKS
            } else {
                SHORT_TRACKS
            };
            out.cost += f64::from(out.short) * price * width;
        }
        out.feasible = missing == 0 && out.blocked.is_empty() && penalty == 0 && out.short == 0;
        out.cost <= limit
    }
}
