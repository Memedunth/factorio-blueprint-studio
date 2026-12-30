//! Would a routed layout become a blueprint? Tiles, arms and power poles of `emitLayout`
//! (`packages/engine/src/rows/emit.ts`), without the entities themselves.
//!
//! The answer is the number of flaws the polishing pays for: consumers left without a pole, `EMIT_FLAWS` when the
//! layout cannot be drawn at all, 0 when it can (`poleDefects` of `packages/engine/src/rows/searchKernel.ts`).

use crate::channel::{belt_hops, pipe_run};
use crate::geometry::{Geometry, Placement};
use crate::problem::{Kind, Problem};
use crate::route::{Assembly, End, Foot, Layout};

/// Flaws of a layout that cannot be drawn (`EmitError`).
pub const EMIT_FLAWS: i32 = 10;
/// A planned arm needs no spare one when it is this much faster than the plan (`armReserve`).
const ARM_RESERVE: f64 = 1.5;
/// Reach of a beacon or a pole slot from its middle, columns.
const NEAR: i32 = 3;
/// Width of the merge of two outside inputs on the west edge does not matter here, only its height.
const MERGE_HEIGHT: i32 = 3;

/// The layout cannot be drawn.
struct EmitError;

/// Consumers without a pole.
struct PoleError(i32);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Tile {
    #[default]
    Free,
    Belt,
    Tunnel,
    Arm,
    LongArm,
    Other,
}

#[derive(Clone, Copy, Debug)]
struct Consumer {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Clone, Copy, Debug)]
struct Slot {
    x: i32,
    y: i32,
    bonus: i32,
}

/// Bonuses of pole places (`SLOT_BONUS`).
const DIRECT: i32 = 3;
const CENTRE: i32 = 2;
const FLANK: i32 = 1;
const BESIDE: i32 = 0;

/// Spare arm of a face whose planned arms work near their limit.
#[derive(Clone, Copy, Debug)]
struct Spare {
    x: i32,
    y: i32,
    slots: usize,
    proto: usize,
    /// Columns of the face in the order of filling, 4 bits each; `width` of them.
    order: u128,
    width: i32,
}

/// Dead end of a belt at the edge of the layout.
#[derive(Clone, Copy, Debug)]
struct DeadEnd {
    x: i32,
    y: i32,
}

/// Buffers of one check, kept between calls.
#[derive(Default)]
pub struct Drafter {
    width: i32,
    height: i32,
    tiles: Vec<Tile>,
    row_y: Vec<i32>,
    first_track: Vec<i32>,
    consumers: Vec<Consumer>,
    /// Columns within reach of a beacon or a hand-over, `row * width + x`.
    served: Vec<bool>,
    /// `2 * machine + top`: columns of the face taken by ports and arms.
    faces: Vec<u32>,
    spares: Vec<Spare>,
    dead_ends: Vec<DeadEnd>,
    /// Crossing tiles of the current channel: `(track, x)`.
    stubs: Vec<(i32, i32)>,
    slots: Vec<Slot>,
    /// Tile -> slot, or `u32::MAX`.
    slot_at: Vec<u32>,
    /// Consumers in reach of every open slot, `words` per slot.
    sets: Vec<u64>,
    poles: Vec<(i32, i32)>,
}

impl Drafter {
    #[inline]
    fn put(&mut self, x: i32, y: i32, tile: Tile) -> Result<(), EmitError> {
        if x < 0 || y < 0 || x >= self.width || y >= self.height {
            return Err(EmitError);
        }
        let place = &mut self.tiles[(y * self.width + x) as usize];
        if *place != Tile::Free {
            return Err(EmitError);
        }
        *place = tile;
        Ok(())
    }

    #[inline]
    fn tile(&self, x: i32, y: i32) -> Tile {
        self.tiles[(y * self.width + x) as usize]
    }

    fn block(&mut self, item: Consumer, electric: bool) -> Result<(), EmitError> {
        for y in item.y..item.y + item.height {
            for x in item.x..item.x + item.width {
                self.put(x, y, Tile::Other)?;
            }
        }
        if electric {
            self.consumers.push(item);
        }
        Ok(())
    }

    fn arm(&mut self, problem: &Problem, proto: usize, x: i32, y: i32) -> Result<(), EmitError> {
        let proto = problem.arms[proto];
        self.put(x, y, if proto.long { Tile::LongArm } else { Tile::Arm })?;
        if proto.electric {
            self.consumers.push(Consumer {
                x,
                y,
                width: 1,
                height: 1,
            });
        }
        Ok(())
    }

    /// Flaws of a feasible layout.
    pub fn defects(
        &mut self,
        problem: &Problem,
        placement: &Placement,
        geometry: &Geometry,
        nets: &impl Layout,
        assembly: &Assembly,
    ) -> i32 {
        match self.draw(problem, placement, geometry, nets, assembly) {
            Ok(Ok(())) => 0,
            Ok(Err(PoleError(open))) => open,
            Err(EmitError) => EMIT_FLAWS,
        }
    }

    fn draw(
        &mut self,
        problem: &Problem,
        placement: &Placement,
        geometry: &Geometry,
        nets: &impl Layout,
        assembly: &Assembly,
    ) -> Result<Result<(), PoleError>, EmitError> {
        self.verticals(geometry, assembly);
        // With rows of beacons all of them stand after the paths.
        let beacons = match problem.beacon_rows {
            Some(_) => &assembly.beacons,
            None => &geometry.beacons,
        };
        self.machines(problem, geometry, beacons)?;
        for channel in 0..assembly.channels.len() {
            self.channel(problem, placement, geometry, nets, assembly, channel)?;
        }
        // Spare arms go first; when they take the last tile of a pole, poles go first (`polesFirst`).
        let base = (self.tiles.clone(), self.consumers.len(), self.faces.clone());
        for index in 0..self.spares.len() {
            self.spare(problem, self.spares[index], false)?;
        }
        self.slot_tiles(problem, geometry, beacons);
        if self.place_poles(problem).is_err() {
            self.tiles = base.0;
            self.consumers.truncate(base.1);
            self.faces = base.2;
            if let Err(error) = self.place_poles(problem) {
                return Ok(Err(error));
            }
            self.put_poles();
            for index in 0..self.spares.len() {
                self.spare(problem, self.spares[index], true)?;
            }
        } else {
            self.put_poles();
        }
        self.turn_dead_ends()?;
        self.west_merges(problem, nets, assembly)?;
        Ok(Ok(()))
    }

    /// Top tile of every row and of the first track of every channel.
    fn verticals(&mut self, geometry: &Geometry, assembly: &Assembly) {
        self.row_y.clear();
        self.first_track.clear();
        self.consumers.clear();
        self.spares.clear();
        self.dead_ends.clear();
        let last = assembly.channels.len() - 1;
        let mut y = 0;
        for (at, channel) in assembly.channels.iter().enumerate() {
            let busy = !channel.segs.is_empty();
            self.first_track.push(y + geometry.lead(at, busy));
            y += geometry.channel_height(at, busy, channel.tracks);
            if at < last {
                self.row_y.push(y);
                y += geometry.row_heights[at];
            }
        }
        self.width = geometry.width;
        self.height = y;
        self.tiles.clear();
        self.tiles
            .resize((self.width * self.height) as usize, Tile::Free);
    }

    fn machines(
        &mut self,
        problem: &Problem,
        geometry: &Geometry,
        beacons: &[(i32, i32)],
    ) -> Result<(), EmitError> {
        self.faces.clear();
        self.faces.resize(2 * problem.machines.len(), u32::MAX);
        self.served.clear();
        self.served
            .resize(self.width as usize * geometry.row_heights.len(), false);
        for (machine, placed) in geometry.machines.iter().enumerate() {
            let kind = problem.kind(machine);
            let item = Consumer {
                x: placed.x,
                y: self.row_y[placed.row as usize] + placed.dy,
                width: kind.width,
                height: kind.height,
            };
            self.block(item, kind.electric)?;
        }
        let mut serve = |row: i32, centre: i32| {
            for x in (centre - NEAR).max(0)..=(centre + NEAR).min(geometry.width - 1) {
                self.served[(row * geometry.width + x) as usize] = true;
            }
        };
        for &(row, x) in beacons {
            serve(row, x + 1);
        }
        for &(row, x, _) in &geometry.directs {
            serve(row, x);
        }
        for &(row, x) in beacons {
            let spare = geometry.row_heights[row as usize] - problem.beacon_height;
            let item = Consumer {
                x,
                y: self.row_y[row as usize] + spare.div_euclid(2),
                width: problem.beacon_width,
                height: problem.beacon_height,
            };
            self.block(item, problem.beacon_electric)?;
        }
        for &(row, x, unit) in &geometry.directs {
            let unit = &problem.units[unit];
            let arms = unit.direct.expect("a hand-over has arms");
            let top = self.row_y[row as usize] + geometry.machines[unit.machines[0]].dy;
            for index in 0..arms.count {
                self.arm(problem, arms.proto, x, top + index)?;
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn channel(
        &mut self,
        problem: &Problem,
        placement: &Placement,
        geometry: &Geometry,
        nets: &impl Layout,
        assembly: &Assembly,
        at: usize,
    ) -> Result<(), EmitError> {
        let channel = &assembly.channels[at];
        let tracks = channel.tracks;
        let first = self.first_track[at];
        let y = |track: i32| first + track - 1;
        let seg_of = |index: usize| {
            let (net, seg) = channel.segs[index];
            let routed = nets.net(net as usize).expect("a routed net");
            (net as usize, routed, &routed.segs[seg as usize])
        };
        // Tiles of crossings: a belt over them goes underground.
        self.stubs.clear();
        for (index, &track) in channel.track.iter().enumerate() {
            let (_, routed, seg) = seg_of(index);
            for exit in routed.exits_of(seg) {
                let next = track + if exit.top { -1 } else { 1 };
                self.stubs.push((next, exit.x));
            }
        }
        for (index, &t) in channel.track.iter().enumerate() {
            let (net, routed, seg) = seg_of(index);
            if problem.nets[net].fluid {
                for (x, _) in pipe_run(routed.joints_of(seg), problem.pipe_reach) {
                    self.put(x, y(t), Tile::Other)?;
                }
                for exit in routed.exits_of(seg) {
                    let edge = if exit.top { 0 } else { tracks + 1 };
                    let next = if exit.top { t - 1 } else { t + 1 };
                    self.put(exit.x, y(next), Tile::Other)?;
                    match exit.foot {
                        Foot::Port if next != edge => {
                            self.put(exit.x, y(edge), Tile::Other)?;
                        }
                        Foot::Deep => {
                            let row = at as i32 - i32::from(exit.top);
                            let (machine, placed) = geometry
                                .machines
                                .iter()
                                .enumerate()
                                .find(|(machine, placed)| {
                                    placed.row == row
                                        && placed.x <= exit.x
                                        && exit.x < placed.x + problem.kind(*machine).width
                                })
                                .expect("a port belongs to a machine");
                            let side = if exit.top {
                                problem.kind(machine).height
                            } else {
                                -1
                            };
                            let top = self.row_y[row as usize] + placed.dy;
                            self.put(exit.x, top + side, Tile::Other)?;
                        }
                        _ => {}
                    }
                }
                continue;
            }
            let end = if seg.dir == 1 { seg.b } else { seg.a };
            let outward = seg.exit == End::None && (seg.leak < 0 || seg.leak >= self.width);
            self.belt(
                problem,
                geometry,
                routed.ports_of(seg),
                (seg.a, seg.b),
                t,
                y(t),
            )?;
            if outward && self.tile(end, y(t)) == Tile::Belt {
                self.dead_ends.push(DeadEnd { x: end, y: y(t) });
            }
            for exit in routed.exits_of(seg) {
                self.put(
                    exit.x,
                    y(if exit.top { t - 1 } else { t + 1 }),
                    Tile::Tunnel,
                )?;
            }
            if let Some(link) = channel.links.iter().find(|link| link.from == index as i32) {
                let to = channel.track[link.to as usize];
                let step = (to - t).signum();
                match (to - t).abs() - 1 {
                    1 => self.put(end, y(t + step), Tile::Belt)?,
                    gap if gap > 1 => {
                        self.put(end, y(t + step), Tile::Tunnel)?;
                        self.put(end, y(to - step), Tile::Tunnel)?;
                    }
                    _ => {}
                }
            }
            for &(machine, top) in routed.ports_of(seg) {
                let near = if top { t == 1 } else { t == tracks };
                let dead_end =
                    if (problem.beaconless || problem.beacon_rows.is_some()) && !near && outward {
                        end
                    } else {
                        -1
                    };
                let row_y = y(if top { 0 } else { tracks + 1 });
                let flipped = placement.flipped[machine as usize];
                self.arms(
                    problem,
                    geometry,
                    Face {
                        machine: machine as usize,
                        top,
                        net,
                        near,
                        east: seg.dir == 1,
                        dead_end,
                        y: row_y,
                        flipped,
                    },
                )?;
            }
        }
        Ok(())
    }

    /// Tiles of a belt on its track; it goes underground where a crossing takes the tile.
    fn belt(
        &mut self,
        problem: &Problem,
        geometry: &Geometry,
        ports: &[(u32, bool)],
        (a, b): (i32, i32),
        track: i32,
        y: i32,
    ) -> Result<(), EmitError> {
        let crossed = |from: i32, to: i32| {
            self.stubs
                .iter()
                .any(|&(t, x)| t == track && from < x && x < to)
        };
        let mut hops = Vec::new();
        if crossed(a, b) {
            let keep: Vec<(i32, i32)> = ports
                .iter()
                .map(|&(machine, _)| {
                    let x = geometry.machines[machine as usize].x;
                    (x, x + problem.kind(machine as usize).width - 1)
                })
                .collect();
            hops = belt_hops(a, b, &keep, problem.belt_reach + 1);
            hops.retain(|&(from, to)| crossed(from, to));
        }
        for x in a..=b {
            match hops.iter().find(|&&(from, to)| from <= x && x <= to) {
                Some(&(from, to)) if x == from || x == to => self.put(x, y, Tile::Tunnel)?,
                Some(_) => {}
                None => self.put(x, y, Tile::Belt)?,
            }
        }
        Ok(())
    }

    fn arms(
        &mut self,
        problem: &Problem,
        geometry: &Geometry,
        face: Face,
    ) -> Result<(), EmitError> {
        let kind = problem.kind(face.machine);
        let solid = problem.pin_of(face.machine, face.net);
        let arms = if face.near { solid.near } else { solid.far };
        let slots = 2 * face.machine + usize::from(face.top);
        if self.faces[slots] == u32::MAX {
            self.faces[slots] = ports_on(kind, face.top, face.flipped);
        }
        let placed = geometry.machines[face.machine];
        // A producer puts at the start of the face downstream, a consumer takes at its end.
        let mut order = [0i32; 32];
        let order = &mut order[..kind.width as usize];
        for (index, dx) in order.iter_mut().enumerate() {
            *dx = if face.east == solid.out {
                index as i32
            } else {
                kind.width - 1 - index as i32
            };
        }
        let served = &self.served[(placed.row * self.width + placed.x) as usize..];
        order.sort_by_key(|&dx| (!served[dx as usize], placed.x + dx == face.dead_end));
        let packed = order
            .iter()
            .rev()
            .fold(0u128, |packed, &dx| packed << 4 | dx as u128);
        let spare = Spare {
            x: placed.x,
            y: face.y,
            slots,
            proto: arms.proto,
            order: packed,
            width: kind.width,
        };
        let capacity = f64::from(arms.count) * problem.arms[arms.proto].speed;
        if capacity < solid.full.min(ARM_RESERVE * solid.rate) {
            self.spares.push(spare);
        }
        if self.fill(problem, spare, arms.count, |_, _| Ok(true))? > 0 {
            return Err(EmitError);
        }
        Ok(())
    }

    /// Puts `count` arms on free columns of a face and returns how many found no place. `try_column` may skip a column.
    fn fill(
        &mut self,
        problem: &Problem,
        face: Spare,
        count: i32,
        try_column: impl Fn(&Self, i32) -> Result<bool, EmitError>,
    ) -> Result<i32, EmitError> {
        let mut left = count;
        for index in 0..face.width {
            if left == 0 {
                break;
            }
            let dx = (face.order >> (4 * index) & 15) as i32;
            if !try_column(self, face.x + dx)? || self.faces[face.slots] >> dx & 1 == 1 {
                continue;
            }
            // An arm over a taken tile leaves the layout or hits a crossing: both are errors of `put`.
            self.arm(problem, face.proto, face.x + dx, face.y)?;
            self.faces[face.slots] |= 1 << dx;
            left -= 1;
        }
        Ok(left)
    }

    /// Spare arm: with `poles_first` only where a pole already reaches and the tile is free.
    fn spare(
        &mut self,
        problem: &Problem,
        face: Spare,
        poles_first: bool,
    ) -> Result<(), EmitError> {
        self.fill(problem, face, 1, |draft, x| {
            Ok(!poles_first
                || (draft.tile(x, face.y) == Tile::Free
                    && draft
                        .poles
                        .iter()
                        .any(|&(px, py)| (px - x).abs() <= NEAR && (py - face.y).abs() <= NEAR)))
        })?;
        Ok(())
    }

    fn slot(&mut self, x: i32, y: i32, bonus: i32) {
        let at = &mut self.slot_at[(y * self.width + x) as usize];
        if *at == u32::MAX {
            *at = self.slots.len() as u32;
            self.slots.push(Slot { x, y, bonus });
        } else {
            let known = &mut self.slots[*at as usize].bonus;
            *known = (*known).max(bonus);
        }
    }

    /// Places for poles in the geometry of rows (`slotTiles`).
    fn slot_tiles(&mut self, problem: &Problem, geometry: &Geometry, beacons: &[(i32, i32)]) {
        self.slots.clear();
        self.slot_at.clear();
        self.slot_at.resize(self.tiles.len(), u32::MAX);
        for &(row, x) in beacons {
            let (top, high) = (self.row_y[row as usize], geometry.row_heights[row as usize]);
            let pad = (high - problem.beacon_height).div_euclid(2);
            let outer = [(top - 1, false), (top + high, false)];
            let flanks =
                (0..pad).flat_map(|depth| [(top + depth, true), (top + high - 1 - depth, true)]);
            for (y, flank) in outer.into_iter().chain(flanks) {
                if y < 0 || y >= self.height {
                    continue;
                }
                for dx in 0..problem.beacon_width {
                    let bonus = if flank {
                        FLANK
                    } else if dx == 1 {
                        CENTRE
                    } else {
                        BESIDE
                    };
                    self.slot(x + dx, y, bonus);
                }
            }
        }
        for &(row, x, unit) in &geometry.directs {
            let unit = &problem.units[unit];
            let count = unit.direct.map_or(0, |arms| arms.count);
            let row_y = self.row_y[row as usize];
            let top = row_y + geometry.machines[unit.machines[0]].dy;
            for depth in count..3 {
                self.slot(x, top + depth, DIRECT);
            }
            if count >= 3 {
                for y in [row_y - 1, row_y + geometry.row_heights[row as usize]] {
                    if y >= 0 && y < self.height {
                        self.slot(x, y, DIRECT);
                    }
                }
            }
        }
        if !problem.beaconless && problem.beacon_rows.is_none() {
            return;
        }
        for row in 0..geometry.row_heights.len() {
            let (top, high) = (self.row_y[row], geometry.row_heights[row]);
            for y in [top - 1, top + high] {
                if y < 0 || y >= self.height {
                    continue;
                }
                for x in 0..self.width {
                    self.slot(x, y, if x % 4 == 1 { CENTRE } else { BESIDE });
                }
            }
            for x in 0..self.width {
                if geometry.is_free(row, x) {
                    for y in top..top + high {
                        self.slot(x, y, FLANK);
                    }
                }
            }
        }
    }

    /// Poles on slots (`placeSlotPoles`): greedy cover, removal of needless ones, joining by shortest chains.
    fn place_poles(&mut self, problem: &Problem) -> Result<(), PoleError> {
        self.poles.clear();
        if self.consumers.is_empty() {
            return Ok(());
        }
        let radius = problem.pole_radius;
        let reach = problem.pole_reach * problem.pole_reach;
        let near = |a: (i32, i32), b: (i32, i32)| {
            f64::from((a.0 - b.0) * (a.0 - b.0) + (a.1 - b.1) * (a.1 - b.1)) <= reach
        };
        let open: Vec<Slot> = self
            .slots
            .iter()
            .copied()
            .filter(|slot| self.tile(slot.x, slot.y) == Tile::Free)
            .collect();
        let words = self.consumers.len().div_ceil(64);
        self.sets.clear();
        self.sets.resize(open.len() * words, 0);
        for (index, item) in self.consumers.iter().enumerate() {
            let covers = |low: i32, size: i32, pole: i32| {
                let middle = f64::from(pole) + 0.5;
                f64::from(low) < middle + radius && f64::from(low + size) > middle - radius
            };
            for (at, slot) in open.iter().enumerate() {
                if covers(item.x, item.width, slot.x) && covers(item.y, item.height, slot.y) {
                    self.sets[at * words + index / 64] |= 1 << (index % 64);
                }
            }
        }
        let set = |at: usize| &self.sets[at * words..(at + 1) * words];
        let mut left = vec![u64::MAX; words];
        if !self.consumers.len().is_multiple_of(64) {
            left[words - 1] = (1 << (self.consumers.len() % 64)) - 1;
        }
        let mut gains: Vec<i32> = (0..open.len())
            .map(|at| set(at).iter().map(|word| word.count_ones() as i32).sum())
            .collect();
        let mut picked: Vec<usize> = Vec::new();
        loop {
            let (mut best, mut score) = (usize::MAX, 0);
            for (at, gain) in gains.iter_mut().enumerate() {
                // Gains only fall, so an old one is an upper bound.
                if *gain == 0 || 8 * *gain + open[at].bonus <= score {
                    continue;
                }
                *gain = set(at)
                    .iter()
                    .zip(&left)
                    .map(|(own, left)| (own & left).count_ones() as i32)
                    .sum();
                let value = 8 * *gain + open[at].bonus;
                if *gain > 0 && value > score {
                    (best, score) = (at, value);
                }
            }
            if best == usize::MAX {
                break;
            }
            picked.push(best);
            for (left, own) in left.iter_mut().zip(set(best)) {
                *left &= !own;
            }
        }
        let without: u32 = left.iter().map(|word| word.count_ones()).sum();
        if without > 0 {
            return Err(PoleError(without as i32));
        }
        for index in picked.clone() {
            let needless = (0..words).all(|word| {
                let others = picked
                    .iter()
                    .filter(|&&other| other != index)
                    .fold(0, |union, &other| union | set(other)[word]);
                set(index)[word] & !others == 0
            });
            if needless {
                picked.retain(|&other| other != index);
            }
        }
        self.poles
            .extend(picked.iter().map(|&at| (open[at].x, open[at].y)));
        loop {
            // The part of the network with the first pole.
            let count = self.poles.len();
            let mut part = vec![false; count];
            part[0] = true;
            let mut queue = vec![0];
            let mut at = 0;
            while at < queue.len() {
                for other in 0..count {
                    if !part[other] && near(self.poles[queue[at]], self.poles[other]) {
                        part[other] = true;
                        queue.push(other);
                    }
                }
                at += 1;
            }
            if queue.len() == count {
                return Ok(());
            }
            const UNSEEN: usize = usize::MAX;
            const ROOT: usize = usize::MAX - 1;
            let place = |at: usize| (open[at].x, open[at].y);
            let touches = |at: usize, joined: bool| {
                (0..count).any(|pole| part[pole] == joined && near(self.poles[pole], place(at)))
            };
            let mut from = vec![UNSEEN; open.len()];
            let mut queue: Vec<usize> = (0..open.len()).filter(|&at| touches(at, true)).collect();
            for &at in &queue {
                from[at] = ROOT;
            }
            let mut head = 0;
            let found = loop {
                let Some(&at) = queue.get(head) else {
                    return Err(PoleError(1));
                };
                head += 1;
                if touches(at, false) {
                    break at;
                }
                for (next, from) in from.iter_mut().enumerate() {
                    if *from == UNSEEN && near(place(next), place(at)) {
                        *from = at;
                        queue.push(next);
                    }
                }
            };
            let mut at = found;
            while at != ROOT {
                self.poles.push(place(at));
                at = from[at];
            }
        }
    }

    fn put_poles(&mut self) {
        for index in 0..self.poles.len() {
            let (x, y) = self.poles[index];
            self.tiles[(y * self.width + x) as usize] = Tile::Other;
        }
    }

    /// A dead end that faces out of the layout turns up or down, or loses its last tile when no arm takes from it.
    fn turn_dead_ends(&mut self) -> Result<(), EmitError> {
        for index in 0..self.dead_ends.len() {
            let DeadEnd { x, y } = self.dead_ends[index];
            let inside = |y: i32| y >= 0 && y < self.height;
            let is_belt = |y: i32| matches!(self.tile(x, y), Tile::Belt | Tile::Tunnel);
            if [y - 1, y + 1].iter().any(|&y| inside(y) && !is_belt(y)) {
                continue;
            }
            let read = [
                (y - 1, Tile::Arm),
                (y + 1, Tile::Arm),
                (y - 2, Tile::LongArm),
                (y + 2, Tile::LongArm),
            ]
            .iter()
            .any(|&(y, arm)| inside(y) && self.tile(x, y) == arm);
            let before = if x == 0 { 1 } else { x - 1 };
            if read || before >= self.width || self.tile(before, y) != Tile::Belt {
                return Err(EmitError);
            }
            self.tiles[(y * self.width + x) as usize] = Tile::Free;
        }
        Ok(())
    }

    /// Two outside inputs of one belt meet in a merge on the west edge: whether all merges have room.
    fn west_merges(
        &self,
        problem: &Problem,
        nets: &impl Layout,
        assembly: &Assembly,
    ) -> Result<(), EmitError> {
        let mut paired: Vec<i32> = Vec::new();
        let mut taken = vec![false; self.height as usize];
        for (at, channel) in assembly.channels.iter().enumerate() {
            for (&(net, index), track) in channel.segs.iter().zip(&channel.track) {
                let seg = &nets.net(net as usize).expect("a routed net").segs[index as usize];
                let net = &problem.nets[net as usize];
                let y = self.first_track[at] + track - 1;
                let enters = seg.entry == End::Edge && seg.dir == 1;
                if enters && !net.fluid && net.from_outside && net.paired {
                    paired.push(y);
                } else if enters || (!net.fluid && seg.exit == End::Edge && seg.dir == -1) {
                    taken[y as usize] = true;
                }
            }
        }
        if paired.is_empty() {
            return Ok(());
        }
        paired.sort_unstable();
        let mut column = taken.clone();
        if merges_fit(&paired, 1, &taken, &mut column) {
            Ok(())
        } else {
            Err(EmitError)
        }
    }
}

/// Whether merges find centres from `least` down: `column` is the belt that leads from a merge to its track.
fn merges_fit(paired: &[i32], least: i32, taken: &[bool], column: &mut [bool]) -> bool {
    let Some((&y, rest)) = paired.split_first() else {
        return true;
    };
    for middle in least..=taken.len() as i32 - 2 {
        if (middle - 1..=middle + 1).any(|y| taken[y as usize]) {
            continue;
        }
        let way = middle.min(y) as usize..=middle.max(y) as usize;
        if column[way.clone()].contains(&true) {
            continue;
        }
        column[way.clone()].fill(true);
        if merges_fit(rest, middle + MERGE_HEIGHT, taken, column) {
            return true;
        }
        column[way].fill(false);
    }
    false
}

/// Face of a machine that arms of a net are put on.
struct Face {
    machine: usize,
    /// The machine stands above the channel.
    top: bool,
    net: usize,
    near: bool,
    /// The belt runs east.
    east: bool,
    /// Column of a dead end that long arms should leave for last, or -1.
    dead_end: i32,
    y: i32,
    flipped: bool,
}

/// Columns of fluid ports on the face towards the channel.
fn ports_on(kind: &Kind, bottom: bool, flipped: bool) -> u32 {
    kind.fluids
        .iter()
        .map(|pin| kind.fluid_at(pin, flipped))
        .filter(|&(_, face)| face == bottom)
        .fold(0, |mask, (dx, _)| mask | 1 << dx)
}
