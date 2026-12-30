//! Exact channel problem between two rows of machines: a port of `tools/row-composer/src/channel.ts`.
//!
//! A channel is a band of `T` horizontal tracks: track 1 lies next to the upper row (through its row of inserters),
//! track `T` next to the lower one; tracks 0 and `T + 1` are the inserter rows themselves. A segment is a horizontal
//! piece of a net with known ends; only its track is unknown. The search goes up from a lower bound of `T` with full
//! backtracking, so the first `T` found is the smallest for these segments.
//!
//! The TypeScript module stays the reference: every rule below mirrors it line by line, including the order of the
//! search, so the node count and therefore the node-limit verdict are the same. `tests/parity.rs` replays problems
//! recorded from the TypeScript solver and requires the same answer for every call.

use std::hash::Hasher;

/// Longest underground pipe gap, tiles (`pipeReach`).
pub const PIPE_REACH: i32 = 10;
/// The solver asks to be replaced once it holds this many segments (`poolSize`).
pub const POOL_SIZE: usize = 12_000;
/// Largest supported track count.
pub const MAX_TRACKS: usize = 12;

/// Arm of a machine that takes from or gives to the segment's net.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArmPin {
    pub machine: i32,
    /// `side === 'top'`: the face of the channel under the upper row.
    pub top: bool,
    pub near: i32,
    pub far: i32,
    pub free: i32,
}

/// Vertical exit of a segment towards a row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stub {
    pub x: i32,
    pub top: bool,
    /// Largest depth: how many foreign tracks may lie between the segment's track and the row.
    pub max_depth: i32,
    /// Fluid port of a machine right at the row.
    pub pin: bool,
}

/// Horizontal piece of one net (`Segment`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Segment {
    pub net: i32,
    pub fluid: bool,
    pub a: i32,
    pub b: i32,
    /// Tile past the dead end of a belt that the belt faces.
    pub leak: Option<i32>,
    /// Pipes: columns of branches in ascending order.
    pub joints: Vec<i32>,
    pub arms: Vec<ArmPin>,
    /// Belts: columns of machines with arms of this net, `[lo, hi]`.
    pub keep: Vec<(i32, i32)>,
    /// Longest distance between the entrance and the exit of an underground belt (0 when absent).
    pub reach: i32,
    pub stubs: Vec<Stub>,
}

/// Move of a net to another track of the same channel: column and indices of two segments of the call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Link {
    pub x: i32,
    pub from: i32,
    pub to: i32,
}

/// Answer of one call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Smallest track count and the track (1-based) of every segment.
    Solved { tracks: i32, track: Vec<i32> },
    /// No assignment up to the largest track count.
    Unsolvable,
    /// The node limit stopped the search (`ChannelLimitError`): not a proof that no assignment exists.
    Limit,
}

/// Tiles of the horizontal pipe run: open pipes and underground pairs between branches; `true` marks a mouth.
pub fn pipe_run(joints: &[i32], reach: i32) -> Vec<(i32, bool)> {
    let mut tiles = Vec::new();
    for (index, &x) in joints.iter().enumerate() {
        tiles.push((x, false));
        let Some(&next) = joints.get(index + 1) else {
            continue;
        };
        let mut from = x + 1;
        while next - from > 1 {
            let to = (next - 1).min(from + reach);
            tiles.push((from, true));
            tiles.push((to, true));
            from = to + 1;
        }
        if from < next {
            tiles.push((from, false));
        }
    }
    tiles
}

/// Places where a belt may go underground: entrance and exit in ascending order; the track between them is free
/// for foreign crossings.
pub fn belt_hops(a: i32, b: i32, keep: &[(i32, i32)], reach: i32) -> Vec<(i32, i32)> {
    let mut hops = Vec::new();
    let mut from = a + 1;
    let gap = |end: i32, from: &mut i32, hops: &mut Vec<(i32, i32)>| {
        while end - *from >= 2 {
            let to = end.min(*from + reach);
            if to - *from < 2 {
                break;
            }
            hops.push((*from, to));
            *from = to + 1;
        }
    };
    let mut sorted = keep.to_vec();
    // Stable, like `Array.prototype.sort`.
    sorted.sort_by_key(|&(lo, _)| lo);
    for (lo, hi) in sorted {
        gap(lo.min(b) - 1, &mut from, &mut hops);
        from = from.max(hi + 1);
    }
    gap(b - 1, &mut from, &mut hops);
    hops
}

/// Tile of a segment on its own track.
#[derive(Clone, Copy, Debug)]
struct Run {
    lo: i32,
    hi: i32,
    open: bool,
}

/// What the rules need from a segment, the same for every track and track count.
#[derive(Clone, Debug, Default)]
struct Facts {
    /// Smallest and largest column of every tile, crossing and leak of the segment on any track (`extent`).
    extent: (i32, i32),
    run: Vec<Run>,
    /// Places where the belt dives under foreign crossings.
    hops: Vec<(i32, i32)>,
    /// Tracks the arms allow, counted from the upper row; a segment without arms there allows all.
    top_arms: u16,
    /// The same, counted from the lower row.
    bottom_arms: u16,
    /// Deepest track the exits allow, counted from the upper and from the lower row.
    top_depth: i32,
    bottom_depth: i32,
    has_top: bool,
    has_bottom: bool,
}

const ALL: u16 = (1 << MAX_TRACKS) - 1;

impl Facts {
    fn new(segment: &Segment, pipe_reach: i32) -> Facts {
        let run = if segment.fluid {
            pipe_run(&segment.joints, pipe_reach)
                .into_iter()
                .map(|(x, mouth)| Run {
                    lo: x,
                    hi: x,
                    open: !mouth,
                })
                .collect()
        } else {
            vec![Run {
                lo: segment.a,
                hi: segment.b,
                open: false,
            }]
        };
        let hops = if segment.fluid {
            Vec::new()
        } else {
            belt_hops(segment.a, segment.b, &segment.keep, segment.reach)
        };
        let arms = |top: bool| {
            let own = || segment.arms.iter().filter(|pin| pin.top == top);
            if own().next().is_none() {
                return ALL;
            }
            u16::from(own().all(|pin| pin.near <= pin.free))
                | u16::from(own().all(|pin| pin.far <= pin.free)) << 1
        };
        let depth = |top: bool| {
            segment
                .stubs
                .iter()
                .filter(|stub| stub.top == top)
                .map(|stub| stub.max_depth)
                .min()
                .unwrap_or(i32::MAX)
        };
        let has = |top: bool| segment.arms.iter().any(|pin| pin.top == top);
        Facts {
            extent: extent(segment),
            run,
            hops,
            top_arms: arms(true),
            bottom_arms: arms(false),
            top_depth: depth(true),
            bottom_depth: depth(false),
            has_top: has(true),
            has_bottom: has(false),
        }
    }

    /// Tracks the segment fits by itself, bit 0 for track 1.
    fn domain(&self, tracks: usize) -> u16 {
        let count = tracks as i32;
        let all = ((1u32 << tracks) - 1) as u16;
        let upper = if self.top_depth >= count {
            all
        } else {
            ((1u32 << (self.top_depth + 1).max(0)) - 1) as u16
        };
        let lower = if self.bottom_depth >= count {
            all
        } else {
            let own = (self.bottom_depth + 1).max(0) as u32;
            // The last `own` tracks.
            all & !((1u32 << (tracks as u32 - own)) - 1) as u16
        };
        let arms = if self.bottom_arms == ALL {
            all
        } else {
            let near = u32::from(self.bottom_arms & 1) << (tracks - 1);
            let far = (u32::from(self.bottom_arms >> 1 & 1) << tracks) >> 2;
            (near | far) as u16
        };
        all & self.top_arms & upper & lower & arms
    }

    fn covers(&self, x: i32) -> bool {
        self.run.iter().any(|run| run.lo <= x && x <= run.hi)
    }

    /// The belt dives under a foreign crossing in the column.
    fn under(&self, x: i32) -> bool {
        self.hops.iter().any(|&(from, to)| from < x && x < to)
    }

    /// A foreign crossing hits a tile of the run in the column.
    fn stops(&self, x: i32) -> bool {
        self.run
            .iter()
            .any(|run| run.lo <= x && x <= run.hi && !(run.lo < run.hi && self.under(x)))
    }

    fn open_at(&self, x: i32) -> bool {
        self.run.iter().any(|run| run.open && run.lo == x)
    }
}

impl Segment {
    /// Whether any tile of the segment on track `at` takes the column of the track.
    fn hits(&self, facts: &Facts, at: i32, tracks: i32, track: i32, x: i32) -> bool {
        (at == track && facts.covers(x))
            || self.stubs.iter().any(|stub| {
                let (next, edge) = if stub.top {
                    (at - 1, 0)
                } else {
                    (at + 1, tracks + 1)
                };
                stub.x == x && (next == track || (stub.pin && edge == track))
            })
    }
}

/// Smallest and largest column of every tile, crossing and leak of the segment on any track: tiles lie between the
/// ends and joints (pipe runs between joints), crossings and their spans stand at stub columns.
fn extent(segment: &Segment) -> (i32, i32) {
    let columns = [segment.a, segment.b]
        .into_iter()
        .chain(segment.joints.iter().copied())
        .chain(segment.stubs.iter().map(|stub| stub.x))
        .chain(segment.leak);
    columns.fold((i32::MAX, i32::MIN), |(lo, hi), x| (lo.min(x), hi.max(x)))
}

/// Forbidden pairs of tracks of two segments, one word for all track counts. Every rule depends either on the
/// difference of the tracks or on whether each of them lies next to a row, because a segment reaches only its
/// own track, the next one and the row itself.
///
/// Bits: 0–4 — the track of `b` minus the track of `a` equal to 0, −1, 1, at most −2, at least 2; then four bits per
/// row, upper and lower, by whether the tracks of `a` and `b` are next to it.
type Relation = u32;

const SAME: Relation = 1;
const ABOVE: Relation = 1 << 1;
const BELOW: Relation = 1 << 2;
const FAR_ABOVE: Relation = 1 << 3;
const FAR_BELOW: Relation = 1 << 4;
/// First bit of the four of the upper row (`true`) and of the lower one.
const fn row_bits(top: bool) -> u32 {
    if top {
        5
    } else {
        9
    }
}

const fn row_bit(top: bool, a_near: bool, b_near: bool) -> Relation {
    1 << (row_bits(top) + (a_near as u32) * 2 + b_near as u32)
}

/// Rules of crossings of `a` against the run and the leak of `b`: a crossing up stands on the track above `a` (`up`),
/// a crossing down on the track below (`down`).
fn crossing_rules(a: &Segment, b: &Segment, fb: &Facts, up: Relation, down: Relation) -> Relation {
    let mut relation = 0;
    for stub in &a.stubs {
        if fb.stops(stub.x) || (!a.fluid && b.leak == Some(stub.x)) {
            relation |= if stub.top { up } else { down };
        }
        // A pipe at a port joins an open pipe of a foreign net on the next track.
        if stub.pin && a.net != b.net && fb.open_at(stub.x) {
            relation |= row_bit(stub.top, true, true);
        }
    }
    relation
}

fn relation_of(a: &Segment, fa: &Facts, b: &Segment, fb: &Facts) -> Relation {
    let mut relation = 0;
    // Extents at least two columns apart: no rule of tiles can fire, since each needs a shared or adjacent column.
    let apart = fa.extent.1 + 1 < fb.extent.0 || fb.extent.1 + 1 < fa.extent.0;
    if !apart {
        let foreign = a.net != b.net;
        // Underground pairs of different pipes on one track do not interleave: a mouth joins the nearest one.
        if a.fluid && b.fluid && a.a <= b.b && b.a <= a.b {
            relation |= SAME;
        }
        for p in &fa.run {
            for q in &fb.run {
                if p.lo <= q.hi && q.lo <= p.hi {
                    relation |= SAME;
                }
                if foreign && p.open && q.open {
                    if p.lo == q.lo {
                        relation |= ABOVE | BELOW;
                    } else if (p.lo - q.lo).abs() == 1 {
                        relation |= SAME;
                    }
                }
            }
        }
        if a.leak.is_some_and(|x| !b.fluid && fb.covers(x))
            || b.leak.is_some_and(|x| !a.fluid && fa.covers(x))
        {
            relation |= SAME;
        }
        // The crossing of `a` stands on the next track: `b` there is one above or below; and the other way round.
        relation |= crossing_rules(a, b, fb, ABOVE, BELOW);
        relation |= crossing_rules(b, a, fa, BELOW, ABOVE);
        for p in &a.stubs {
            for q in &b.stubs {
                if p.x != q.x {
                    // Two ports side by side take open pipes on both tiles at the row.
                    if foreign && p.pin && q.pin && p.top == q.top && (p.x - q.x).abs() == 1 {
                        relation |= row_bit(p.top, true, true);
                    }
                    continue;
                }
                if p.top == q.top {
                    // Both crossings end at the row in the same column.
                    relation |= SAME;
                    if a.fluid == b.fluid {
                        relation |= ABOVE | BELOW | FAR_ABOVE | FAR_BELOW;
                    } else {
                        if q.pin {
                            relation |= row_bit(p.top, true, false);
                        }
                        if p.pin {
                            relation |= row_bit(p.top, false, true);
                        }
                        if p.pin && q.pin {
                            relation |= row_bit(p.top, false, false);
                        }
                    }
                } else if a.fluid == b.fluid {
                    relation |= if p.top { FAR_ABOVE } else { FAR_BELOW };
                } else {
                    relation |= if p.top { TWO_ABOVE } else { TWO_BELOW };
                }
            }
        }
    }
    // Arms of two nets on one face of a machine share its columns.
    for p in &a.arms {
        for q in &b.arms {
            if p.machine != q.machine || p.top != q.top {
                continue;
            }
            for a_near in [false, true] {
                for b_near in [false, true] {
                    let count = |pin: &ArmPin, near: bool| if near { pin.near } else { pin.far };
                    if count(p, a_near) + count(q, b_near) > p.free {
                        relation |= row_bit(p.top, a_near, b_near);
                    }
                }
            }
        }
    }
    relation
}

/// Exactly two tracks above or below: crossings of a belt and a pipe that meet on the track between.
const TWO_ABOVE: Relation = 1 << 13;
const TWO_BELOW: Relation = 1 << 14;

/// Tracks of `b` (bit 0 for track 1) that the relation allows when `a` takes the track with the number `at` from zero.
#[inline]
fn allowed(relation: Relation, at: usize, tracks: usize) -> u16 {
    if relation == 0 {
        return u16::MAX;
    }
    let own = 1u32 << at;
    let below_all = !(own | (own - 1));
    let mut banned = 0;
    let when = |bit: Relation, mask: u32| if relation & bit != 0 { mask } else { 0 };
    banned |= when(SAME, own);
    banned |= when(ABOVE, own >> 1);
    banned |= when(BELOW, own << 1);
    banned |= when(FAR_ABOVE, (own >> 1).saturating_sub(1));
    banned |= when(FAR_BELOW, below_all & !(own << 1));
    banned |= when(TWO_ABOVE, own >> 2);
    banned |= when(TWO_BELOW, own << 2);
    for (top, edge) in [(true, 0), (false, tracks - 1)] {
        let bits = relation >> (row_bits(top) + 2 * u32::from(at == edge));
        let near = 1u32 << edge;
        banned |= if bits & 2 != 0 { near } else { 0 };
        banned |= if bits & 1 != 0 { !near } else { 0 };
    }
    !banned as u16
}

/// Fewest tracks by belts over one column (`lowerBound` of `channel.ts`).
fn lower_bound(pool: &[Segment], ids: &[u32]) -> i32 {
    let edges = || {
        ids.iter()
            .map(|&id| &pool[id as usize])
            .filter(|segment| !segment.fluid)
    };
    let mut best = usize::from(!ids.is_empty());
    for edge in edges() {
        let over = edges()
            .filter(|other| other.a <= edge.a && edge.a <= other.b)
            .count();
        best = best.max(over);
    }
    best as i32
}

/// Hasher of pair keys: the keys are already well spread integers, so a mixing step is enough.
#[derive(Default)]
pub struct PairHasher(u64);

impl Hasher for PairHasher {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        // Lists of columns: cheap steps over eight bytes, one good one at the end.
        let mut hash = self.0;
        let mut step =
            |word: u64| hash = (hash.rotate_left(5) ^ word).wrapping_mul(0x517c_c1b7_2722_0a95);
        let (words, tail) = bytes.as_chunks::<8>();
        words
            .iter()
            .for_each(|&word| step(u64::from_le_bytes(word)));
        tail.iter().for_each(|&byte| step(u64::from(byte)));
        self.write_u64(hash);
    }

    fn write_u64(&mut self, value: u64) {
        let mut x = self.0 ^ value;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        self.0 = x ^ (x >> 31);
    }
}

/// The node limit was reached.
struct Limit;

/// Answer of `ChannelSolver::tracks`; the tracks themselves stay in the buffer of the solver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Solved(i32),
    Unsolvable,
    Limit,
}

/// A pair whose relation is not known in this call yet.
const UNKNOWN: Relation = u32::MAX;

/// Buffers of one call, kept between calls so that the search does not allocate.
#[derive(Default)]
struct Scratch {
    ids: Vec<usize>,
    /// Track of every segment, 1-based; 0 — not chosen yet.
    chosen: Vec<i32>,
    /// Domains (bit masks of tracks) per depth: `depth * size + segment`.
    domains: Vec<u16>,
    /// Relation of every pair `segment * size + other` of this call, `UNKNOWN` until first needed.
    pairs: Vec<Relation>,
    spans: Vec<(i32, i32, i32)>,
    /// First pin of every machine on a side and whether a second one was met.
    faces: Vec<(i32, i32, i32, i32, bool)>,
}

/// State of one track count.
struct Search<'a> {
    links: &'a [Link],
    tracks: usize,
    budget: f64,
    scratch: Scratch,
}

/// Solver with shared memory: the placement search meets the same segments and pairs of segments again and again,
/// so their facts and relations are computed once. The memory does not change any answer.
pub struct ChannelSolver {
    /// Longest underground pipe gap, tiles.
    pipe_reach: i32,
    pool: Vec<Segment>,
    facts: Vec<Facts>,
    /// Relations of pairs, one place per hash: `(key, relation)`; a pair that lost its place is computed again.
    pairs: Vec<(u64, Relation)>,
    scratch: Scratch,
}

const PAIRS: usize = 1 << 16;

impl Default for ChannelSolver {
    fn default() -> Self {
        Self::with_pipe_reach(PIPE_REACH)
    }
}

impl ChannelSolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_pipe_reach(pipe_reach: i32) -> Self {
        ChannelSolver {
            pipe_reach,
            pool: Vec::new(),
            facts: Vec::new(),
            pairs: vec![(u64::MAX, 0); PAIRS],
            scratch: Scratch::default(),
        }
    }

    /// Forgets every segment and pair; the buffers stay.
    pub fn clear(&mut self) {
        self.pool.clear();
        self.facts.clear();
        self.pairs.fill((u64::MAX, 0));
    }

    /// Segment by its number.
    pub fn segment(&self, id: u32) -> &Segment {
        &self.pool[id as usize]
    }

    /// Number of segments held.
    pub fn len(&self) -> usize {
        self.pool.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pool.is_empty()
    }

    /// The caller replaces a full solver (`get full`).
    pub fn full(&self) -> bool {
        self.pool.len() >= POOL_SIZE
    }

    /// Appends a segment and returns its number. Deduplication by key stays with the caller (`segmentKey` of
    /// `channel.ts`), so both solvers number the same segments the same way.
    pub fn add(&mut self, segment: Segment) -> u32 {
        self.facts.push(Facts::new(&segment, self.pipe_reach));
        self.pool.push(segment);
        (self.pool.len() - 1) as u32
    }

    fn relation(&mut self, a: usize, b: usize) -> Relation {
        let key = (a as u64) << 32 | b as u64;
        let at = (key.wrapping_mul(0x9e37_79b9_7f4a_7c15) >> (64 - PAIRS.ilog2())) as usize;
        if self.pairs[at].0 != key {
            let relation =
                relation_of(&self.pool[a], &self.facts[a], &self.pool[b], &self.facts[b]);
            self.pairs[at] = (key, relation);
        }
        self.pairs[at].1
    }

    /// Whether the ports have room for any track count: next to a row only two tracks are in reach, so one column
    /// holds at most two nets with arms on the same side, and two nets on a face take one short and one long arm.
    pub fn possible(&mut self, ids: &[u32]) -> bool {
        let ChannelSolver {
            pool,
            facts,
            scratch,
            ..
        } = self;
        for top in [true, false] {
            let own = || {
                ids.iter().map(|&id| id as usize).filter(|&id| {
                    if top {
                        facts[id].has_top
                    } else {
                        facts[id].has_bottom
                    }
                })
            };
            for id in own() {
                let a = pool[id].a;
                let over = own().filter(|&id| pool[id].a <= a && a <= pool[id].b);
                if over.count() > 2 {
                    return false;
                }
            }
            // Only the first two pins of a machine on this side count.
            let faces = &mut scratch.faces;
            faces.clear();
            for id in own() {
                for pin in pool[id].arms.iter().filter(|pin| pin.top == top) {
                    match faces.iter_mut().find(|face| face.0 == pin.machine) {
                        Some((.., true)) => {}
                        Some((_, near, far, free, second)) => {
                            if (*near + pin.far).min(*far + pin.near) > *free {
                                return false;
                            }
                            *second = true;
                        }
                        None => faces.push((pin.machine, pin.near, pin.far, pin.free, false)),
                    }
                }
            }
            if faces
                .iter()
                .any(|&(_, near, far, free, second)| !second && near.min(far) > free)
            {
                return false;
            }
        }
        true
    }

    /// Fewest tracks by belts over one column.
    pub fn density(&self, ids: &[u32]) -> i32 {
        lower_bound(&self.pool, ids)
    }

    /// Smallest track count and the track of every segment. `node_limit` stops only the placement search (then
    /// `Outcome::Limit`, not a false "no assignment"); `f64::INFINITY` means no limit.
    pub fn solve(
        &mut self,
        ids: &[u32],
        links: &[Link],
        max_tracks: i32,
        node_limit: f64,
    ) -> Result<Outcome, String> {
        if max_tracks > MAX_TRACKS as i32 && !ids.is_empty() {
            return Err(format!("At most {MAX_TRACKS} tracks are supported"));
        }
        if let Some(&id) = ids.iter().find(|&&id| id as usize >= self.pool.len()) {
            return Err(format!(
                "segment {id} is not interned ({} held)",
                self.pool.len()
            ));
        }
        Ok(match self.tracks(ids, links, max_tracks, node_limit) {
            Verdict::Solved(tracks) => Outcome::Solved {
                tracks,
                track: self.chosen().to_vec(),
            },
            Verdict::Unsolvable => Outcome::Unsolvable,
            Verdict::Limit => Outcome::Limit,
        })
    }

    /// Tracks of the last solved call.
    pub fn chosen(&self) -> &[i32] {
        &self.scratch.chosen
    }

    /// `solve` for interned segments and at most `MAX_TRACKS` tracks; the tracks are in `chosen`.
    pub fn tracks(
        &mut self,
        ids: &[u32],
        links: &[Link],
        max_tracks: i32,
        node_limit: f64,
    ) -> Verdict {
        self.scratch.chosen.clear();
        if ids.is_empty() {
            return Verdict::Solved(0);
        }
        if !self.possible(ids) {
            return Verdict::Unsolvable;
        }
        let size = ids.len();
        let mut scratch = std::mem::take(&mut self.scratch);
        scratch.ids.clear();
        scratch.ids.extend(ids.iter().map(|&id| id as usize));
        scratch.pairs.clear();
        scratch.pairs.resize(size * size, UNKNOWN);
        scratch.domains.clear();
        scratch.domains.resize((size + 1) * size, 0);
        scratch.chosen.resize(size, 0);
        let mut search = Search {
            links,
            tracks: 0,
            budget: node_limit,
            scratch,
        };
        let mut verdict = Verdict::Unsolvable;
        for tracks in lower_bound(&self.pool, ids)..=max_tracks {
            search.tracks = tracks as usize;
            let mut empty = false;
            for index in 0..size {
                let domain = self.facts[search.scratch.ids[index]].domain(tracks as usize);
                search.scratch.domains[index] = domain;
                empty |= domain == 0;
            }
            if empty {
                continue;
            }
            match self.search(&mut search, 0, size) {
                Err(Limit) => verdict = Verdict::Limit,
                Ok(true) => verdict = Verdict::Solved(tracks),
                Ok(false) => continue,
            }
            break;
        }
        self.scratch = search.scratch;
        verdict
    }

    /// Backtracking over bit-mask domains, narrowed after every step.
    fn search(&mut self, s: &mut Search, depth: usize, left: usize) -> Result<bool, Limit> {
        if left == 0 {
            return Ok(true);
        }
        s.budget -= 1.0;
        if s.budget < 0.0 {
            return Err(Limit);
        }
        let size = s.scratch.ids.len();
        let current = depth * size;
        let next = current + size;
        let mut index = 0;
        let mut fewest = u32::MAX;
        let domains = &s.scratch.domains[current..next];
        for (candidate, (&chosen, &domain)) in s.scratch.chosen.iter().zip(domains).enumerate() {
            if chosen == 0 && domain.count_ones() < fewest {
                index = candidate;
                fewest = domain.count_ones();
            }
        }
        let mut open = s.scratch.domains[current + index];
        while open != 0 {
            let t = open.trailing_zeros() as usize;
            open &= open - 1;
            s.scratch.chosen[index] = t as i32 + 1;
            let mut alive = s.links.is_empty() || self.links_fit(s);
            let mut other = 0;
            while other < size && alive {
                if s.scratch.chosen[other] == 0 {
                    let slot = index * size + other;
                    let mut relation = s.scratch.pairs[slot];
                    if relation == UNKNOWN {
                        relation = self.relation(s.scratch.ids[index], s.scratch.ids[other]);
                        s.scratch.pairs[slot] = relation;
                    }
                    let narrowed =
                        s.scratch.domains[current + other] & allowed(relation, t, s.tracks);
                    s.scratch.domains[next + other] = narrowed;
                    alive = narrowed != 0;
                }
                other += 1;
            }
            if alive && self.search(s, depth + 1, left - 1)? {
                return Ok(true);
            }
            s.scratch.chosen[index] = 0;
        }
        Ok(false)
    }

    /// Moves between tracks of the channel: tiles next to both ends depend on two tracks, so they are checked here.
    fn links_fit(&self, s: &mut Search) -> bool {
        let tracks = s.tracks as i32;
        let Scratch {
            ids, chosen, spans, ..
        } = &mut s.scratch;
        let chosen_at = |index: i32| -> i32 {
            usize::try_from(index)
                .ok()
                .and_then(|index| chosen.get(index).copied())
                .unwrap_or(0)
        };
        spans.clear();
        for link in s.links {
            let (start, end) = (chosen_at(link.from), chosen_at(link.to));
            if start == 0 || end == 0 {
                continue;
            }
            if (start - end).abs() > 8 {
                return false;
            }
            if (start - end).abs() < 2 {
                continue;
            }
            let step = (end - start).signum();
            let span = (start.min(end) + 1, start.max(end) - 1);
            let x = link.x;
            if spans
                .iter()
                .any(|&(y, lo, hi)| y == x && lo <= span.1 && span.0 <= hi)
            {
                return false;
            }
            spans.push((x, span.0, span.1));
            for (index, &at) in chosen.iter().enumerate() {
                if at == 0 {
                    continue;
                }
                let (segment, facts) = (&self.pool[ids[index]], &self.facts[ids[index]]);
                if [start + step, end - step].iter().any(|&track| {
                    segment.hits(facts, at, tracks, track, x)
                        || (at == track && segment.leak == Some(x))
                }) {
                    return false;
                }
                if !segment.fluid
                    && segment.stubs.iter().any(|stub| {
                        let (lo, hi) = if stub.top {
                            (0, at - 1)
                        } else {
                            (at + 1, tracks + 1)
                        };
                        stub.x == x && lo <= span.1 && span.0 <= hi
                    })
                {
                    return false;
                }
            }
        }
        true
    }
}

/// One channel problem without a node limit (`solveChannel`).
pub fn solve_channel(segments: &[Segment], links: &[Link], max_tracks: i32) -> Option<Outcome> {
    let mut solver = ChannelSolver::new();
    let ids: Vec<u32> = segments
        .iter()
        .map(|segment| solver.add(segment.clone()))
        .collect();
    solver
        .solve(&ids, links, max_tracks, f64::INFINITY)
        .ok()
        .filter(|outcome| *outcome != Outcome::Unsolvable)
}

#[cfg(test)]
mod tests {
    //! The cases of `tests/invariants/row-composer.test.ts`, "channel problem of the row composer".
    use super::*;

    fn belt(net: i32, a: i32, b: i32) -> Segment {
        Segment {
            net,
            a,
            b,
            ..Default::default()
        }
    }

    fn arm(machine: i32, top: bool, near: i32, far: i32) -> ArmPin {
        ArmPin {
            machine,
            top,
            near,
            far,
            free: 3,
        }
    }

    fn solve(segments: &[Segment]) -> Option<(i32, Vec<i32>)> {
        match solve_channel(segments, &[], 12) {
            Some(Outcome::Solved { tracks, track }) => Some((tracks, track)),
            _ => None,
        }
    }

    fn tracks(segments: &[Segment]) -> i32 {
        solve(segments).expect("solvable").0
    }

    #[test]
    fn track_count_equals_density_without_crossings() {
        assert_eq!(solve(&[]), Some((0, vec![])));
        assert_eq!(tracks(&[belt(1, 0, 4), belt(2, 5, 9)]), 1);
        assert_eq!(tracks(&[belt(1, 0, 6), belt(2, 4, 9), belt(3, 8, 12)]), 2);
    }

    #[test]
    fn dead_end_does_not_face_a_foreign_belt() {
        let leaking = Segment {
            leak: Some(5),
            ..belt(1, 0, 4)
        };
        assert_eq!(tracks(&[leaking, belt(2, 5, 9)]), 2);
    }

    #[test]
    fn a_crossing_takes_a_tile_of_the_next_track() {
        let up = |segment: Segment, x: i32, reach: i32| Segment {
            stubs: vec![Stub {
                x,
                top: true,
                max_depth: 3,
                pin: false,
            }],
            reach,
            ..segment
        };
        let crossed = solve(&[up(belt(1, 2, 8), 2, 0), up(belt(2, 0, 6), 6, 0)]).unwrap();
        assert_eq!(crossed.0, 3);
        assert!((crossed.1[0] - crossed.1[1]).abs() > 1);
        // Away from the ports the lower belt dives under the crossing, and no third track is needed.
        assert_eq!(
            tracks(&[up(belt(1, 2, 12), 2, 7), up(belt(2, 0, 10), 10, 7)]),
            2
        );
    }

    #[test]
    fn short_arm_takes_track_one_long_arm_track_two() {
        let with = |segment: Segment, pin: ArmPin| Segment {
            arms: vec![pin],
            ..segment
        };
        assert_eq!(
            solve(&[
                with(belt(1, 0, 5), arm(0, true, 1, 1)),
                with(belt(2, 0, 5), arm(0, true, 1, 4))
            ]),
            Some((2, vec![2, 1]))
        );
        let three: Vec<Segment> = (1..=3)
            .map(|net| with(belt(net, 0, 5), arm(0, true, 1, 1)))
            .collect();
        assert_eq!(solve(&three), None);
    }

    #[test]
    fn shared_feed_of_two_rows_limits_the_channel_to_three_tracks() {
        let shared = Segment {
            arms: vec![arm(0, true, 1, 1), arm(1, false, 1, 1)],
            ..belt(1, 0, 5)
        };
        assert_eq!(tracks(std::slice::from_ref(&shared)), 1);
        assert_eq!(
            solve(&[shared.clone(), belt(2, 0, 5), belt(3, 0, 5)]),
            Some((3, vec![2, 1, 3]))
        );
        assert_eq!(
            solve(&[shared, belt(2, 0, 5), belt(3, 0, 5), belt(4, 0, 5)]),
            None
        );
    }

    #[test]
    fn pipes_of_different_fluids_do_not_touch() {
        let pipe = |net: i32, joints: Vec<i32>| Segment {
            net,
            fluid: true,
            a: joints[0],
            b: *joints.last().unwrap(),
            joints,
            ..Default::default()
        };
        assert_eq!(tracks(&[pipe(1, vec![0, 8]), pipe(2, vec![4, 12])]), 2);
        assert_eq!(tracks(&[pipe(1, vec![0, 8]), pipe(2, vec![0, 8])]), 3);
    }

    #[test]
    fn node_limit_reports_a_limit_and_not_unsolvable() {
        let mut solver = ChannelSolver::new();
        let ids: Vec<u32> = (1..=6).map(|net| solver.add(belt(net, 0, 5))).collect();
        assert_eq!(solver.solve(&ids, &[], 9, 3.0), Ok(Outcome::Limit));
        assert!(matches!(
            solver.solve(&ids, &[], 9, f64::INFINITY),
            Ok(Outcome::Solved { tracks: 6, .. })
        ));
        assert!(solver.solve(&ids, &[], 13, f64::INFINITY).is_err());
    }

    #[test]
    fn pipe_run_and_belt_hops_match_the_typescript_helpers() {
        assert_eq!(
            pipe_run(&[0, 3, 20], 10),
            vec![
                (0, false),
                (1, true),
                (2, true),
                (3, false),
                (4, true),
                (14, true),
                (15, true),
                (19, true),
                (20, false)
            ]
        );
        assert_eq!(
            belt_hops(0, 20, &[(8, 10)], 5),
            vec![(1, 6), (11, 16), (17, 19)]
        );
        assert_eq!(belt_hops(0, 20, &[], 0), Vec::<(i32, i32)>::new());
    }
}
