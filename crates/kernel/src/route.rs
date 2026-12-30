//! Route search of the compact factory composer: a port of `CompactCorridor.search` and `findRoute`
//! (`packages/engine/src/assemblers/compactCorridor.ts`, `compactSearch.ts`).
//!
//! The interface is data only. The corridor keeps its state in flat per-tile arrays (layout in
//! `tools/kernel-parity/src/format.ts`), a search takes its inputs as integer and float words and returns
//! integer words. Nothing calls back into JavaScript: the extra step cost that the TypeScript router passes as a
//! closure arrives as a sparse list of tiles and values.
//!
//! The search must give the same result as the TypeScript module bit for bit, so every cost is summed in the same
//! order, the open list is the same binary heap with the same tie-breaks, and no hash map decides an order.
//!
//! Every placement rule depends only on the tile, the direction and the inputs of the search, so its answer is kept
//! per tile (`Facts`, `Tile`) until the next search. The number of expanded states does not change, only their price.

use std::cell::Cell;

/// Coarse cell size of the channel map (`channelCell` in `compactCorridor.ts`).
pub const CHANNEL_CELL: i32 = 4;
const RIP_PENALTY: f64 = 6.0;
const STEP_X: [i32; 4] = [0, 1, 0, -1];
const STEP_Y: [i32; 4] = [-1, 0, 1, 0];

/// Bits of the `tile` state array.
pub mod tile_bit {
    pub const BLOCKED: i32 = 1 << 0;
    pub const OCCUPIED: i32 = 1 << 1;
    pub const RIPABLE: i32 = 1 << 2;
    pub const INFO: i32 = 1 << 3;
    pub const FLUID: i32 = 1 << 4;
    pub const FACE_SHIFT: i32 = 5;
    pub const BELT_SHIFT: i32 = 9;
    pub const WALL_SHIFT: i32 = 12;
}

/// Indices of the state arrays, as in `StateArray` of `format.ts`.
pub mod state_array {
    pub const TILE: u32 = 0;
    pub const RESOURCE: u32 = 1;
    pub const RESERVED: u32 = 2;
    pub const ESCAPE: u32 = 3;
    pub const FLUID_WALLS: u32 = 4;
    pub const SPANS: u32 = 5;
    pub const COUNT: u32 = 6;
}

/// Layout of the integer search words, as in `SearchInt` of `format.ts`.
mod word {
    pub const KIND: usize = 0;
    pub const RELAXED: usize = 1;
    pub const CROSSABLE: usize = 2;
    pub const PREFER_TUNNELS: usize = 3;
    pub const CLEANUP: usize = 4;
    pub const REACH: usize = 5;
    pub const RESOURCE: usize = 6;
    pub const ESCAPE_OWNER: usize = 7;
    pub const HAS_WINDOW: usize = 8;
    pub const HAS_CELLS: usize = 9;
    /// Informational: whether the router passed an extra cost; an empty cost list adds nothing either way.
    #[allow(dead_code)]
    pub const HAS_EXTRA: usize = 10;
    pub const SOURCES: usize = 11;
    pub const TARGETS: usize = 12;
    pub const OWNERS: usize = 13;
    pub const COSTS: usize = 14;
    pub const CELLS: usize = 15;
    pub const HEADER: usize = 16;
}

/// Search status in the output words.
pub mod status {
    pub const NONE: i32 = 0;
    pub const FOUND: i32 = 1;
    pub const EXHAUSTED: i32 = 2;
}

/// Digest of the state arrays that every probed tile needs, one word per tile (`Corridor::flags`).
mod flag {
    pub const BLOCKED: u32 = 1 << 0;
    pub const OCCUPIED: u32 = 1 << 1;
    pub const RIPABLE: u32 = 1 << 2;
    /// A reserve or an escape holds the tile.
    pub const HELD: u32 = 1 << 3;
    pub const BORDER: u32 = 1 << 4;
    /// Per span slot: a tunnel run, then a tunnel run that rip-up cannot remove.
    pub const SPAN: u32 = 1 << 5;
    pub const FIXED_SPAN: u32 = 1 << 9;
}

/// Corridor state of one floorplan in flat arrays.
#[derive(Clone, Debug)]
pub struct Corridor {
    pub width: i32,
    pub height: i32,
    pub columns: i32,
    pub tile: Vec<i32>,
    pub resource: Vec<i32>,
    pub reserved: Vec<i32>,
    pub escape: Vec<i32>,
    pub fluid_walls: Vec<i32>,
    pub spans: Vec<i32>,
    flags: Vec<u32>,
}

impl Corridor {
    pub fn new(width: i32, height: i32, columns: i32) -> Self {
        let count = (width.max(0) * height.max(0)) as usize;
        let edge = |tile: usize| {
            let (x, y) = (tile as i32 % width, tile as i32 / width);
            x < 1 || y < 1 || x >= width - 1 || y >= height - 1
        };
        Corridor {
            width,
            height,
            columns,
            tile: vec![0; count],
            resource: vec![0; count],
            reserved: vec![0; count],
            escape: vec![0; count],
            fluid_walls: vec![0; 4 * count],
            spans: vec![0; 4 * count],
            flags: (0..count)
                .map(|tile| if edge(tile) { flag::BORDER } else { 0 })
                .collect(),
        }
    }

    fn array_mut(&mut self, array: u32) -> Option<&mut Vec<i32>> {
        match array {
            state_array::TILE => Some(&mut self.tile),
            state_array::RESOURCE => Some(&mut self.resource),
            state_array::RESERVED => Some(&mut self.reserved),
            state_array::ESCAPE => Some(&mut self.escape),
            state_array::FLUID_WALLS => Some(&mut self.fluid_walls),
            state_array::SPANS => Some(&mut self.spans),
            _ => None,
        }
    }

    /// Writes changed values into one state array.
    pub fn apply(&mut self, array: u32, indices: &[u32], values: &[i32]) -> Result<(), String> {
        if indices.len() != values.len() {
            return Err("indices and values differ in length".into());
        }
        let target = self
            .array_mut(array)
            .ok_or_else(|| format!("unknown state array {array}"))?;
        for (&index, &value) in indices.iter().zip(values) {
            *target
                .get_mut(index as usize)
                .ok_or_else(|| format!("state index {index} outside array {array}"))? = value;
        }
        let stride = match array {
            state_array::FLUID_WALLS => return Ok(()),
            state_array::SPANS => 4,
            _ => 1,
        };
        for &index in indices {
            self.refresh(index as usize / stride);
        }
        Ok(())
    }

    fn refresh(&mut self, tile: usize) {
        let bits = self.tile[tile];
        let mut flags = self.flags[tile] & flag::BORDER;
        for (bit, value) in [
            (flag::BLOCKED, bits & tile_bit::BLOCKED != 0),
            (flag::OCCUPIED, bits & tile_bit::OCCUPIED != 0),
            (flag::RIPABLE, bits & tile_bit::RIPABLE != 0),
            (
                flag::HELD,
                self.reserved[tile] != 0 || self.escape[tile] != 0,
            ),
        ] {
            if value {
                flags |= bit;
            }
        }
        for (slot, &owner) in self.spans[4 * tile..4 * tile + 4].iter().enumerate() {
            if owner != 0 {
                flags |= flag::SPAN << slot;
                if owner != 2 {
                    flags |= flag::FIXED_SPAN << slot;
                }
            }
        }
        self.flags[tile] = flags;
    }
}

/// Inputs of one search, borrowed from the integer and float words.
pub struct SearchInput<'a> {
    fluid: bool,
    relaxed: bool,
    crossable: i32,
    prefer_tunnels: bool,
    cleanup: bool,
    reach: i32,
    resource: i32,
    escape_owner: i32,
    window: Option<[f64; 4]>,
    cells: Option<&'a [i32]>,
    sources: &'a [i32],
    targets: &'a [i32],
    owners: &'a [i32],
    cost_tiles: &'a [i32],
    cost_values: &'a [f64],
    limit: f64,
    budget: f64,
}

impl<'a> SearchInput<'a> {
    pub fn parse(ints: &'a [i32], floats: &'a [f64]) -> Result<Self, String> {
        if ints.len() < word::HEADER || floats.len() < 2 {
            return Err("search words too short".into());
        }
        let count = |at: usize| {
            usize::try_from(ints[at]).map_err(|_| format!("negative count at word {at}"))
        };
        let mut at = word::HEADER;
        let mut take = |length: usize| -> Result<&'a [i32], String> {
            let slice = ints.get(at..at + length).ok_or("search words truncated")?;
            at += length;
            Ok(slice)
        };
        let sources = take(4 * count(word::SOURCES)?)?;
        let targets = take(3 * count(word::TARGETS)?)?;
        let owners = take(count(word::OWNERS)?)?;
        let cost_tiles = take(count(word::COSTS)?)?;
        let cells = take(count(word::CELLS)?)?;
        let has_window = ints[word::HAS_WINDOW] != 0;
        let mut float_at = 2;
        let window = if has_window {
            let bounds = floats.get(2..6).ok_or("window words missing")?;
            float_at = 6;
            Some([bounds[0], bounds[1], bounds[2], bounds[3]])
        } else {
            None
        };
        let cost_values = floats
            .get(float_at..float_at + cost_tiles.len())
            .ok_or("cost words missing")?;
        Ok(SearchInput {
            fluid: ints[word::KIND] == 1,
            relaxed: ints[word::RELAXED] != 0,
            crossable: ints[word::CROSSABLE],
            prefer_tunnels: ints[word::PREFER_TUNNELS] != 0,
            cleanup: ints[word::CLEANUP] != 0,
            reach: ints[word::REACH],
            resource: ints[word::RESOURCE],
            escape_owner: ints[word::ESCAPE_OWNER],
            window,
            cells: (ints[word::HAS_CELLS] != 0).then_some(cells),
            sources,
            targets,
            owners,
            cost_tiles,
            cost_values,
            limit: floats[0],
            budget: floats[1],
        })
    }
}

/// Result of one search: the route, or why there is none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub status: i32,
    /// Search budget spent: one unit per expanded state, as `SearchBudget.spend` counts it.
    pub expansions: i64,
    /// Index of the source mouth (`sources.indexOf`), or -1.
    pub start: i32,
    /// Index of the target mouth, or -1.
    pub goal: i32,
    pub tiles: Vec<i32>,
}

impl Outcome {
    fn none(status: i32, expansions: i64) -> Self {
        Outcome {
            status,
            expansions,
            start: -1,
            goal: -1,
            tiles: Vec::new(),
        }
    }

    /// Output words in the layout of `Output` in `format.ts`.
    pub fn to_words(&self) -> Vec<i32> {
        let mut words = Vec::with_capacity(5 + self.tiles.len());
        words.extend([
            self.status,
            self.expansions as i32,
            self.start,
            self.goal,
            self.tiles.len() as i32,
        ]);
        words.extend(&self.tiles);
        words
    }
}

/// Bits of `Cell::bits`: what is known about a tile in the running search. The first seven are set when the tile is
/// first touched, the rest when a rule first asks.
mod cell {
    pub const AVAILABLE: u32 = 1 << 0;
    pub const BORDER: u32 = 1 << 1;
    pub const START: u32 = 1 << 2;
    pub const GOAL: u32 = 1 << 3;
    pub const SOURCE: u32 = 1 << 4;
    pub const TARGET: u32 = 1 << 5;
    /// Goal tile that a route may enter.
    pub const USABLE: u32 = 1 << 6;
    /// Per axis: a tunnel run of this kind covers the tile.
    pub const SPAN: u32 = 1 << 7;
    pub const FACES_KNOWN: u32 = 1 << 9;
    /// A surface piece with a predecessor fits here, apart from the axis rule and the next tile.
    pub const PLAIN: u32 = 1 << 10;
    pub const WALLED: u32 = 1 << 11;
    /// Per direction: a belt outputs into the tile from there (belts), or that face may open (fluids).
    pub const FACE_SHIFT: u32 = 12;
    /// Per axis: whether the crossing rule is known, and whether it forbids a lane along the axis.
    pub const AXIS_KNOWN: u32 = 1 << 16;
    pub const AXIS_CLOSED: u32 = 1 << 18;
    /// Per direction: whether a tunnel exit is known to fit or not, and whether it fits.
    pub const EXIT_KNOWN: u32 = 1 << 20;
    pub const EXIT_FITS: u32 = 1 << 24;
}

/// Known facts about one tile. Valid only while `stamp` equals the generation of the search, so nothing is cleared
/// between searches.
#[derive(Clone, Default)]
struct Facts {
    stamp: Cell<u32>,
    bits: Cell<u32>,
}

/// Search state of an available tile, in two cache lines.
#[derive(Clone, Default)]
#[repr(C, align(64))]
struct Tile {
    /// Weighted distance to the nearest goal.
    estimate: Cell<f64>,
    /// Extra cost of stepping onto the tile.
    step: Cell<f64>,
    /// Parent and best known cost of the eight states: arrival direction * 2 + tunnel exit.
    parents: [Cell<i32>; 8],
    costs: [Cell<f64>; 8],
}

/// Integer with the order of the float: the heap compares integers. NaN and negative zero never occur in costs.
#[inline(always)]
fn key(value: f64) -> i64 {
    let bits = value.to_bits() as i64;
    bits ^ (((bits >> 63) as u64) >> 1) as i64
}

/// Inverse of `key`.
#[inline(always)]
fn value(key: i64) -> f64 {
    f64::from_bits((key ^ (((key >> 63) as u64) >> 1) as i64) as u64)
}

#[derive(Clone, Copy)]
struct Entry {
    score: i64,
    cost: i64,
    state: u32,
    origin: u32,
}

impl Entry {
    /// Lower score first, deeper states first on ties.
    #[inline(always)]
    fn before(&self, other: &Entry) -> bool {
        (self.score < other.score) | ((self.score == other.score) & (self.cost > other.cost))
    }
}

/// Binary heap with the element order of `SearchArena`: equal entries leave in the order the TypeScript heap gives.
#[derive(Default)]
struct Heap(Vec<Entry>);

impl Heap {
    #[inline]
    fn push(&mut self, entry: Entry) {
        let mut hole = self.0.len();
        self.0.push(entry);
        let heap = self.0.as_mut_slice();
        while hole > 0 {
            let parent = (hole - 1) >> 1;
            if !entry.before(&heap[parent]) {
                break;
            }
            heap[hole] = heap[parent];
            hole = parent;
        }
        heap[hole] = entry;
    }

    /// The hole goes down to a leaf along the smaller children, then the last entry climbs back past everything not
    /// smaller than it. The path is sorted, so it stops where the usual top-down sift would.
    #[inline]
    fn pop(&mut self) -> Option<Entry> {
        let last = self.0.pop()?;
        let heap = self.0.as_mut_slice();
        let length = heap.len();
        if length == 0 {
            return Some(last);
        }
        let top = heap[0];
        let mut hole = 0;
        // Two levels at a time: the three comparisons do not wait for each other.
        while let Some([a, b, c, d]) = heap
            .get(4 * hole + 3..)
            .and_then(|rest| rest.first_chunk::<4>())
        {
            let left = 2 * hole + 1;
            let right = usize::from(heap[left + 1].before(&heap[left]));
            let (near, far) = (usize::from(b.before(a)), usize::from(d.before(c)));
            let child = left + right;
            let grand = 2 * child + 1 + (near ^ ((near ^ far) & right.wrapping_neg()));
            heap[hole] = heap[child];
            heap[child] = heap[grand];
            hole = grand;
        }
        loop {
            let left = 2 * hole + 1;
            if left + 1 < length {
                let child = left + usize::from(heap[left + 1].before(&heap[left]));
                heap[hole] = heap[child];
                hole = child;
            } else {
                if left < length {
                    heap[hole] = heap[left];
                    hole = left;
                }
                break;
            }
        }
        while hole > 0 {
            let parent = (hole - 1) >> 1;
            if heap[parent].before(&last) {
                break;
            }
            heap[hole] = heap[parent];
            hole = parent;
        }
        heap[hole] = last;
        Some(top)
    }
}

/// Scratch memory of the search, reused between searches and corridors.
#[derive(Default)]
pub struct Kernel {
    generation: u32,
    facts: Vec<Facts>,
    tiles: Vec<Tile>,
    heap: Heap,
    marks: Vec<u8>,
    start_dir: Vec<i8>,
    extra: Vec<f64>,
    touched: Vec<usize>,
}

/// One search over one corridor: the rules of `CompactCorridor.search`.
struct Search<'a> {
    corridor: &'a Corridor,
    input: &'a SearchInput<'a>,
    marks: &'a [u8],
    start_dir: &'a [i8],
    extra: &'a [f64],
    generation: u32,
    facts: &'a [Facts],
    tiles: &'a [Tile],
    goal_xy: Vec<(i32, i32)>,
    goals: Vec<End>,
    weight: f64,
    /// Offsets to the neighbouring tiles; every available tile is inside the border, so they never leave the grid.
    steps: [usize; 4],
    split_bundles: bool,
    /// The crossing rule applies: a crossable corridor and no rip-up.
    crossing: bool,
    run_limit: i32,
}

/// Whether a piece may stand on the tile at all.
#[inline]
fn available(
    corridor: &Corridor,
    input: &SearchInput,
    tile: usize,
    (x, y): (i32, i32),
    marks: u32,
) -> bool {
    let flags = corridor.flags[tile];
    if flags & (flag::BORDER | flag::BLOCKED) != 0 {
        return false;
    }
    if flags & flag::OCCUPIED != 0 && !(input.relaxed && flags & flag::RIPABLE != 0) {
        return false;
    }
    if let Some([left, top, right, bottom]) = input.window {
        let (fx, fy) = (f64::from(x), f64::from(y));
        if fx < left || fy < top || fx >= right || fy >= bottom {
            return false;
        }
    }
    let end = marks & (cell::START | cell::GOAL) != 0;
    if let Some(cells) = input.cells {
        let channel = (y / CHANNEL_CELL * corridor.columns + x / CHANNEL_CELL) as usize;
        if cells.get(channel).copied().unwrap_or(0) == 0 && !end {
            return false;
        }
    }
    if flags & flag::HELD == 0 {
        return true;
    }
    let owner = corridor.reserved[tile];
    let escape = corridor.escape[tile];
    (escape == 0 || escape == input.escape_owner)
        && (owner == 0 || (end && input.owners.contains(&owner)))
}

impl Search<'_> {
    #[inline]
    fn occupied(&self, tile: usize) -> bool {
        self.corridor.flags[tile] & flag::OCCUPIED != 0
    }

    #[inline]
    fn ripable(&self, tile: usize) -> bool {
        self.corridor.flags[tile] & flag::RIPABLE != 0
    }

    /// Bits of the tile, worked out on its first touch in this search.
    #[inline(always)]
    fn cell(&self, tile: usize) -> u32 {
        let facts = &self.facts[tile];
        if facts.stamp.get() == self.generation {
            facts.bits.get()
        } else {
            self.touch(tile)
        }
    }

    #[inline(never)]
    fn touch(&self, tile: usize) -> u32 {
        let flags = self.corridor.flags[tile];
        let mut bits = u32::from(self.marks[tile]);
        if flags & flag::BORDER != 0 {
            bits |= cell::BORDER;
        }
        let spans = if self.input.relaxed {
            flag::FIXED_SPAN
        } else {
            flag::SPAN
        };
        for axis in 0..2 {
            if flags & (spans << (u32::from(self.input.fluid) * 2 + axis)) != 0 {
                bits |= cell::SPAN << axis;
            }
        }
        let x = tile as i32 % self.corridor.width;
        let y = tile as i32 / self.corridor.width;
        if available(self.corridor, self.input, tile, (x, y), bits) {
            bits |= cell::AVAILABLE;
            let mut nearest = i32::MAX;
            for &(gx, gy) in &self.goal_xy {
                nearest = nearest.min((x - gx).abs() + (y - gy).abs());
            }
            let extra = self.extra[tile];
            let record = &self.tiles[tile];
            record.estimate.set(self.weight * f64::from(nearest));
            record.step.set(if self.input.relaxed {
                extra
                    + if flags & flag::RIPABLE != 0 {
                        RIP_PENALTY
                    } else {
                        0.0
                    }
            } else {
                extra
            });
            for best in &record.costs {
                best.set(f64::INFINITY);
            }
        }
        self.facts[tile].stamp.set(self.generation);
        self.facts[tile].bits.set(bits);
        bits
    }

    fn run(&self, x: i32, y: i32, dx: i32, dy: i32) -> i32 {
        let c = self.corridor;
        let mut length = 0;
        let (mut nx, mut ny) = (x + dx, y + dy);
        while length < self.run_limit && nx >= 0 && ny >= 0 && nx < c.width && ny < c.height {
            if !self.occupied((ny * c.width + nx) as usize) {
                break;
            }
            length += 1;
            nx += dx;
            ny += dy;
        }
        length
    }

    /// A lane along the axis would thicken a parallel run beyond tunnel reach.
    fn thick(&self, x: i32, y: i32, axis: i32) -> bool {
        let (dx, dy) = (1 - axis, axis);
        self.run(x, y, dx, dy) + self.run(x, y, -dx, -dy) + 1 >= self.run_limit
    }

    /// Filling a tile next to a group must leave room to exit one tunnel and enter the next.
    fn blocks_landing(&self, x: i32, y: i32, axis: i32) -> bool {
        let c = self.corridor;
        let (dx, dy) = (1 - axis, axis);
        let before = self.run(x, y, -dx, -dy);
        let after = self.run(x, y, dx, dy);
        let pinched = |length: i32, sign: i32| {
            let nx = x + sign * (length + 2) * dx;
            let ny = y + sign * (length + 2) * dy;
            nx >= 0
                && ny >= 0
                && nx < c.width
                && ny < c.height
                && self.occupied((ny * c.width + nx) as usize)
                && before + after + 3 + self.run(nx, ny, sign * dx, sign * dy) > self.run_limit
        };
        let occupied = before + after;
        occupied >= self.run_limit || (occupied > 0 && (pinched(before, -1) || pinched(after, 1)))
    }

    #[inline]
    fn learn(&self, tile: usize, bits: u32) -> u32 {
        let known = &self.facts[tile].bits;
        known.set(known.get() | bits);
        known.get()
    }

    /// The crossing rule allows a lane through the tile along the axis of `dir`.
    #[inline]
    fn open_axis(&self, tile: usize, dir: usize) -> bool {
        if !self.crossing {
            return true;
        }
        let axis = dir & 1;
        let bits = self.cell(tile);
        if bits & (cell::START | cell::GOAL) != 0 {
            return true;
        }
        if bits & (cell::AXIS_KNOWN << axis) != 0 {
            return bits & (cell::AXIS_CLOSED << axis) == 0;
        }
        let x = tile as i32 % self.corridor.width;
        let y = tile as i32 / self.corridor.width;
        let closed = if self.split_bundles {
            self.blocks_landing(x, y, axis as i32)
        } else {
            self.thick(x, y, axis as i32)
        };
        self.learn(
            tile,
            (cell::AXIS_KNOWN | if closed { cell::AXIS_CLOSED } else { 0 }) << axis,
        );
        !closed
    }

    /// Bits of an available tile together with its faces and the fit of a surface piece.
    #[inline(always)]
    fn faces(&self, tile: usize) -> u32 {
        let bits = self.cell(tile);
        if bits & cell::FACES_KNOWN != 0 {
            bits
        } else {
            self.learn_faces(tile)
        }
    }

    #[inline(never)]
    fn learn_faces(&self, tile: usize) -> u32 {
        let c = self.corridor;
        let input = self.input;
        let mut faces = 0;
        let mut bits = cell::FACES_KNOWN;
        for dir in 0..4 {
            let other = tile.wrapping_add(self.steps[dir]);
            let neighbour = c.tile[other];
            let back = (dir as i32 + 2) & 3;
            let passable = input.relaxed && self.ripable(other);
            let set = if input.fluid {
                let wall = c.fluid_walls[4 * tile + dir];
                (wall == 0 || wall == input.resource + 1)
                    && (neighbour & tile_bit::INFO == 0
                        || neighbour & tile_bit::FLUID == 0
                        || c.resource[other] == input.resource
                        || neighbour & (1 << (tile_bit::FACE_SHIFT + back)) == 0
                        || passable)
            } else {
                (neighbour >> tile_bit::BELT_SHIFT) & 7 == back + 1 && !passable
            };
            faces |= u32::from(set) << dir;
        }
        if input.fluid {
            if faces == 15 {
                bits |= cell::PLAIN;
            }
        } else if (c.tile[tile] >> tile_bit::WALL_SHIFT) & 15 != 0 {
            bits |= cell::WALLED;
        } else if faces == 0 {
            bits |= cell::PLAIN;
        }
        self.learn(tile, bits | (faces << cell::FACE_SHIFT))
    }

    /// `PLAIN` for the first piece of a route: its own source may open or output into the tile.
    fn plain_start(&self, tile: usize, bits: u32) -> bool {
        if self.input.fluid {
            return bits & cell::PLAIN != 0;
        }
        let walls = (self.corridor.tile[tile] >> tile_bit::WALL_SHIFT) & 15;
        if walls != 0
            && (bits & cell::START == 0 || walls & !(1 << i32::from(self.start_dir[tile])) != 0)
        {
            return false;
        }
        (0..4).all(|dir| {
            bits & (1 << (cell::FACE_SHIFT + dir)) == 0
                || u32::from(self.marks[tile.wrapping_add(self.steps[dir as usize])]) & cell::SOURCE
                    != 0
        })
    }

    /// A belt may continue into the neighbour; pipes do not need it.
    #[inline(always)]
    fn leads_on(&self, tile: usize, dir: usize) -> bool {
        self.input.fluid
            || self.cell(tile.wrapping_add(self.steps[dir])) & (cell::AVAILABLE | cell::TARGET) != 0
    }

    /// A tunnel along `dir` may surface on the tile.
    #[inline(always)]
    fn exit_fits(&self, tile: usize, dir: usize, bits: u32) -> bool {
        if bits & (cell::EXIT_KNOWN << dir) != 0 {
            bits & (cell::EXIT_FITS << dir) != 0
        } else {
            self.learn_exit(tile, dir)
        }
    }

    #[inline(never)]
    fn learn_exit(&self, tile: usize, dir: usize) -> bool {
        let bits = self.faces(tile);
        let faces = (bits >> cell::FACE_SHIFT) & 15;
        // A tunnel exit keeps its direction: on a goal tile that needs another one it could only loop back.
        let fits = (bits & cell::USABLE == 0
            || self
                .goals
                .iter()
                .any(|goal| goal.tile == tile && goal.dir == dir))
            && (!self.split_bundles || self.open_axis(tile, dir))
            && if self.input.fluid {
                faces & (1 << dir) != 0
            } else {
                bits & cell::WALLED == 0
                    && faces & !(1 << ((dir + 2) & 3)) == 0
                    && self.leads_on(tile, dir)
            };
        self.learn(
            tile,
            (cell::EXIT_KNOWN | if fits { cell::EXIT_FITS } else { 0 }) << dir,
        );
        fits
    }

    /// Adds a state of an available tile unless a route at least as cheap already reaches it.
    #[inline(always)]
    fn admit(
        &self,
        heap: &mut Heap,
        (tile, slot): (usize, usize),
        cost: f64,
        parent: i32,
        origin: u32,
    ) {
        let record = &self.tiles[tile];
        if record.costs[slot & 7].get() <= cost {
            return;
        }
        record.costs[slot & 7].set(cost);
        record.parents[slot & 7].set(parent);
        let estimate = record.estimate.get();
        heap.push(Entry {
            score: key(cost + estimate),
            cost: key(cost),
            state: (tile * 8 + slot) as u32,
            origin,
        });
    }

    /// `findRoute`: integer Manhattan A* over directional states with straight underground jumps.
    /// `Err` carries the spent budget when the budget ran out.
    fn find_route(&self, starts: &[End], heap: &mut Heap) -> Result<(Found, i64), i64> {
        if self.goals.is_empty() || starts.is_empty() {
            return Ok((None, 0));
        }
        let input = self.input;
        let (tunnel, tunnel_step, bend) = if input.cleanup {
            (3.0, 1.0, 1.0)
        } else if input.prefer_tunnels {
            (1.4, 0.4, 0.55)
        } else {
            (if input.fluid { 1.5 } else { 2.5 }, 1.0, 0.15)
        };
        heap.0.clear();
        for (origin, start) in starts.iter().enumerate() {
            if self.cell(start.tile) & cell::AVAILABLE != 0 {
                self.admit(heap, (start.tile, start.dir * 2), 0.0, -1, origin as u32);
            }
        }
        let mut remaining = input.budget;
        let mut spent: i64 = 0;
        let mut expansions: f64 = 0.0;
        while let Some(Entry {
            cost,
            state,
            origin,
            ..
        }) = heap.pop()
        {
            let tile = (state >> 3) as usize;
            let slot = (state & 7) as usize;
            let cost = value(cost);
            if self.tiles[tile].costs[slot].get() != cost {
                continue;
            }
            spent += 1;
            remaining -= 1.0;
            if remaining < 0.0 {
                return Err(spent);
            }
            expansions += 1.0;
            if expansions > input.limit {
                return Ok((None, spent));
            }
            let arrival = slot >> 1;
            let exit = slot & 1 != 0;
            // An exit was tested when it was admitted; other pieces are tested here.
            let bits = self.faces(tile);
            let plain = exit
                || if self.tiles[tile].parents[slot].get() < 0 {
                    self.plain_start(tile, bits)
                } else {
                    bits & cell::PLAIN != 0
                };
            let through = exit || (plain && self.open_axis(tile, arrival));
            if through && bits & cell::USABLE != 0 {
                for (index, goal) in self.goals.iter().enumerate() {
                    if goal.tile != tile {
                        continue;
                    }
                    let reached = if exit {
                        goal.dir == arrival
                    } else {
                        self.open_axis(tile, goal.dir) && self.leads_on(tile, goal.dir)
                    };
                    if reached {
                        return Ok((
                            Some((self.path(state as i32), origin as usize, index)),
                            spent,
                        ));
                    }
                }
            }
            let start_tile = starts[origin as usize].tile;
            for dir in 0..4 {
                if dir == (arrival + 2) & 3 || (exit && dir != arrival) {
                    continue;
                }
                let next = tile.wrapping_add(self.steps[dir]);
                if through && (exit || self.open_axis(tile, dir)) {
                    // A belt also needs an available neighbour or a target mouth, so availability covers both rules.
                    if self.cell(next) & cell::AVAILABLE != 0 && next != start_tile {
                        let step = cost
                            + 1.0
                            + if dir == arrival { 0.0 } else { bend }
                            + self.tiles[next].step.get();
                        self.admit(heap, (next, dir * 2), step, state as i32, origin);
                    }
                }
                // A tunnel entrance exposes only its rear face and may fit where a surface piece cannot.
                if exit || dir != arrival {
                    continue;
                }
                let enters = if input.fluid {
                    bits & (1 << (cell::FACE_SHIFT + ((arrival as u32 + 2) & 3))) != 0
                } else {
                    plain
                };
                let covered = cell::SPAN << (dir & 1);
                if !enters
                    || bits & covered != 0
                    || (self.split_bundles && !self.open_axis(tile, dir))
                {
                    continue;
                }
                let mut end = next;
                // A run already under the next tile blocks every length.
                if self.cell(end) & (covered | cell::BORDER) != 0 {
                    continue;
                }
                for length in 2..=input.reach {
                    end = end.wrapping_add(self.steps[dir]);
                    let ahead = self.cell(end);
                    if ahead & (covered | cell::BORDER) != 0 {
                        break;
                    }
                    if ahead & cell::AVAILABLE != 0 && self.exit_fits(end, dir, ahead) {
                        let step = cost
                            + f64::from(length) * tunnel_step
                            + tunnel
                            + self.tiles[end].step.get();
                        self.admit(heap, (end, dir * 2 + 1), step, state as i32, origin);
                    }
                }
            }
        }
        Ok((None, spent))
    }

    fn path(&self, last: i32) -> Vec<i32> {
        let mut tiles = Vec::new();
        let mut step = last;
        while step >= 0 {
            tiles.push(step >> 3);
            step = self.tiles[(step >> 3) as usize].parents[(step & 7) as usize].get();
        }
        tiles.reverse();
        tiles
    }
}

#[derive(Clone, Copy)]
struct End {
    tile: usize,
    dir: usize,
}

type Found = Option<(Vec<i32>, usize, usize)>;

impl Kernel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Runs one search; `ints` and `floats` follow `SearchInt` and `SearchFloat` of `format.ts`.
    pub fn search_words(
        &mut self,
        corridor: &Corridor,
        ints: &[i32],
        floats: &[f64],
    ) -> Result<Outcome, String> {
        let input = SearchInput::parse(ints, floats)?;
        Ok(self.search(corridor, &input))
    }

    /// Makes room for the tiles of a corridor and forgets the cells of the previous search.
    fn reset(&mut self, count: usize) {
        if self.facts.len() < count {
            self.facts = vec![Facts::default(); count];
            self.tiles = vec![Tile::default(); count];
            self.marks.resize(count, 0);
            self.start_dir.resize(count, -1);
            self.extra.resize(count, 0.0);
            self.generation = 0;
        }
        self.generation += 1;
        if self.generation == u32::MAX {
            self.facts.fill(Facts::default());
            self.generation = 1;
        }
    }

    /// `CompactCorridor.search`: one net over the current corridor state.
    pub fn search(&mut self, corridor: &Corridor, input: &SearchInput) -> Outcome {
        let width = corridor.width;
        let height = corridor.height;
        self.reset((width * height) as usize);
        let inside = |x: i32, y: i32| x >= 1 && y >= 1 && x < width - 1 && y < height - 1;
        let mut starts = Vec::new();
        let mut start_alias = Vec::new();
        for source in input.sources.as_chunks::<4>().0 {
            let (tx, ty, dir) = (source[0], source[1], source[2] as usize);
            let (x, y) = (tx + STEP_X[dir], ty + STEP_Y[dir]);
            if !inside(x, y) {
                continue;
            }
            let tile = (y * width + x) as usize;
            starts.push(End { tile, dir });
            start_alias.push(source[3]);
            self.mark(tile, cell::START);
            self.start_dir[tile] = dir as i8;
            self.mark((ty * width + tx) as usize, cell::SOURCE);
        }
        let mut goals = Vec::new();
        for (index, target) in input.targets.as_chunks::<3>().0.iter().enumerate() {
            let (tx, ty, dir) = (target[0], target[1], target[2] as usize);
            let back = (dir + 2) & 3;
            let (x, y) = (tx + STEP_X[back], ty + STEP_Y[back]);
            if !inside(x, y) {
                continue;
            }
            let tile = (y * width + x) as usize;
            goals.push((End { tile, dir }, index as i32));
            self.mark(tile, cell::GOAL);
            self.mark((ty * width + tx) as usize, cell::TARGET);
        }
        for (&tile, &value) in input.cost_tiles.iter().zip(input.cost_values) {
            self.extra[tile as usize] = value;
        }
        goals.retain(|&(End { tile, .. }, _)| {
            let (x, y) = (tile as i32 % width, tile as i32 / width);
            let marks = u32::from(self.marks[tile]);
            available(corridor, input, tile, (x, y), marks)
        });
        for (goal, _) in &goals {
            self.marks[goal.tile] |= cell::USABLE as u8;
        }
        let split_bundles = input.crossable == 2 && !input.relaxed && !input.fluid;
        let search = Search {
            corridor,
            input,
            marks: &self.marks,
            start_dir: &self.start_dir,
            extra: &self.extra,
            generation: self.generation,
            facts: &self.facts,
            tiles: &self.tiles,
            goal_xy: goals
                .iter()
                .map(|(goal, _)| (goal.tile as i32 % width, goal.tile as i32 / width))
                .collect(),
            goals: goals.iter().map(|&(goal, _)| goal).collect(),
            weight: if input.fluid { 1.15 } else { 1.3 },
            steps: std::array::from_fn(|dir| (STEP_X[dir] + STEP_Y[dir] * width) as usize),
            split_bundles,
            crossing: input.crossable != 0 && !input.relaxed,
            run_limit: if split_bundles {
                input.reach - 1
            } else {
                (input.reach - 1).max(3)
            },
        };
        let outcome = match search.find_route(&starts, &mut self.heap) {
            Ok((Some((tiles, start, goal)), spent)) => {
                let mut sorted = tiles.clone();
                sorted.sort_unstable();
                sorted.dedup();
                if sorted.len() != tiles.len() {
                    Outcome::none(status::NONE, spent)
                } else {
                    Outcome {
                        status: status::FOUND,
                        expansions: spent,
                        start: start_alias[start],
                        goal: goals[goal].1,
                        tiles,
                    }
                }
            }
            Ok((None, spent)) => Outcome::none(status::NONE, spent),
            Err(spent) => Outcome::none(status::EXHAUSTED, spent),
        };
        for &tile in &self.touched {
            self.marks[tile] = 0;
            self.start_dir[tile] = -1;
        }
        self.touched.clear();
        for &tile in input.cost_tiles {
            self.extra[tile as usize] = 0.0;
        }
        outcome
    }

    fn mark(&mut self, tile: usize, mark: u32) {
        self.touched.push(tile);
        self.marks[tile] |= mark as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `SearchArena.push` and `pop` written the way TypeScript does them, with swaps.
    #[derive(Default)]
    struct Swapping(Vec<Entry>);

    impl Swapping {
        fn push(&mut self, entry: Entry) {
            let mut index = self.0.len();
            self.0.push(entry);
            while index > 0 && self.0[index].before(&self.0[(index - 1) >> 1]) {
                self.0.swap(index, (index - 1) >> 1);
                index = (index - 1) >> 1;
            }
        }

        fn pop(&mut self) -> Option<Entry> {
            let last = self.0.len().checked_sub(1)?;
            self.0.swap(0, last);
            let top = self.0.pop();
            let mut index = 0;
            while 2 * index + 1 < last {
                let mut child = 2 * index + 1;
                if child + 1 < last && self.0[child + 1].before(&self.0[child]) {
                    child += 1;
                }
                if !self.0[child].before(&self.0[index]) {
                    break;
                }
                self.0.swap(child, index);
                index = child;
            }
            top
        }
    }

    #[test]
    fn heap_keeps_the_typescript_order_of_equal_entries() {
        let mut seed = 1u32;
        let mut random = |below: u32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 16) % below
        };
        let (mut heap, mut expected) = (Heap::default(), Swapping::default());
        let ids = |entries: &[Entry]| entries.iter().map(|entry| entry.state).collect::<Vec<_>>();
        for state in 0..20_000 {
            // Few distinct keys, so most comparisons end in ties; the size swings between empty and a few hundred.
            if random(1_000) < if state / 1_000 % 2 == 0 { 650 } else { 350 } {
                let entry = Entry {
                    score: key(f64::from(random(12)) * 1.3),
                    cost: key(f64::from(random(3)) * 0.15),
                    state,
                    origin: 0,
                };
                heap.push(entry);
                expected.push(entry);
            } else {
                let popped = heap.pop().map(|entry| entry.state);
                assert_eq!(popped, expected.pop().map(|entry| entry.state));
            }
            assert_eq!(ids(&heap.0), ids(&expected.0));
        }
    }

    #[test]
    fn keys_keep_the_order_of_costs() {
        let costs = [-2.5, -0.45, 0.0, 0.15, 1.0, 1.0 + f64::EPSILON, 25_000.3];
        for pair in costs.windows(2) {
            assert!(key(pair[0]) < key(pair[1]));
        }
        for cost in costs {
            assert_eq!(value(key(cost)), cost);
        }
    }
}
