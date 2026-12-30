//! Search state and random moves of the placement (`packages/engine/src/rows/search/place.ts`).

use crate::geometry::Placement;
use crate::plain::Random;
use crate::problem::Problem;
use std::rc::Rc;

/// Most rows of a layout, rows of beacons included.
pub const MAX_ROWS: usize = 256;

/// Rows made of groups of units; a group is a run of equal machines that moves as one.
#[derive(Debug, Default)]
pub struct State {
    /// `rows` hold numbers of groups; the rest is by machine and unit as in any placement.
    pub order: Placement,
    pub groups: Rc<Vec<Vec<usize>>>,
}

impl Clone for State {
    fn clone(&self) -> Self {
        State {
            order: self.order.clone(),
            groups: Rc::clone(&self.groups),
        }
    }

    fn clone_from(&mut self, other: &Self) {
        self.order.clone_from(&other.order);
        self.groups.clone_from(&other.groups);
    }
}

impl State {
    /// State of a placement whose units move one by one.
    pub fn single(placement: &Placement) -> State {
        let units = placement.gaps.len();
        State {
            order: placement.clone(),
            groups: Rc::new((0..units).map(|id| vec![id]).collect()),
        }
    }

    /// Placement of the state.
    pub fn expand(&self, out: &mut Placement) {
        out.flipped.clone_from(&self.order.flipped);
        out.swapped.clone_from(&self.order.swapped);
        out.gaps.clone_from(&self.order.gaps);
        out.pad_left = self.order.pad_left;
        out.pad_right = self.order.pad_right;
        out.beacon_rows.clone_from(&self.order.beacon_rows);
        out.rows.resize_with(self.order.rows.len(), Vec::new);
        for (row, groups) in out.rows.iter_mut().zip(&self.order.rows) {
            row.clear();
            row.extend(groups.iter().flat_map(|&group| &self.groups[group]));
        }
    }

    /// Whether a row of machines is left without any (`hollow`).
    pub fn has_empty_row(&self) -> bool {
        let rows = self.order.rows.iter().enumerate();
        rows.filter(|(_, row)| row.is_empty())
            .any(|(at, _)| !self.is_band(at))
    }

    fn is_band(&self, row: usize) -> bool {
        let bands = &self.order.beacon_rows;
        bands.as_ref().is_some_and(|bands| bands.contains(&row))
    }

    /// Start with rows of beacons at every `B` of the pattern (`patternState`): rows of machines are filled in turn.
    pub fn patterned(problem: &Problem, pattern: &str, size: usize) -> State {
        let machines = pattern.bytes().filter(|&kind| kind == b'M').count();
        let mut state = State::start(problem, machines, size);
        let mut lines = std::mem::take(&mut state.order.rows).into_iter();
        let mut bands = Vec::new();
        for (row, kind) in pattern.bytes().enumerate() {
            state.order.rows.push(if kind == b'B' {
                bands.push(row);
                Vec::new()
            } else {
                lines.next().expect("a row for every M")
            });
        }
        state.order.beacon_rows = Some(bands);
        state.order.pad_left = 2;
        state.order.pad_right = 2;
        state
    }

    /// Move of the rows of beacons (`moveBands`); rows of machines keep their order. The new number of every old row of
    /// machines goes to `moved`; `false`: the move does not apply.
    pub fn move_bands(&mut self, random: &mut Random, moved: &mut Vec<Option<usize>>) -> bool {
        let old = self.order.rows.len();
        // Old row of machines, or `None` for a row of beacons.
        let mut kinds: Vec<Option<usize>> = (0..old)
            .map(|row| (!self.is_band(row)).then_some(row))
            .collect();
        let own: Vec<usize> = (0..old).filter(|&row| self.is_band(row)).collect();
        let roll = random.draw();
        if roll < 0.6 && !own.is_empty() {
            let at = own[random.pick(own.len())];
            kinds.remove(at);
            let to = if random.draw() < 0.5 {
                (at + 1).min(kinds.len())
            } else {
                at.saturating_sub(1)
            };
            kinds.insert(to, None);
        } else if roll < 0.8 && own.len() > 1 {
            kinds.remove(own[random.pick(own.len())]);
        } else {
            let to = random.pick(kinds.len() + 1);
            kinds.insert(to, None);
        }
        if kinds.windows(2).any(|pair| pair == [None, None]) {
            return false;
        }
        moved.clear();
        moved.resize(old, None);
        let mut lines = std::mem::take(&mut self.order.rows);
        let bands = self.order.beacon_rows.get_or_insert_with(Vec::new);
        bands.clear();
        for (row, kind) in kinds.iter().enumerate() {
            self.order.rows.push(match *kind {
                None => {
                    bands.push(row);
                    Vec::new()
                }
                Some(from) => {
                    moved[from] = Some(row);
                    std::mem::take(&mut lines[from])
                }
            });
        }
        true
    }

    /// Start of the search (`startState`): groups in a row, rows about equally wide, every other row backwards.
    pub fn start(problem: &Problem, rows: usize, size: usize) -> State {
        let groups = group_units(problem, size);
        let widths: Vec<i32> = groups
            .iter()
            .map(|units| units.iter().map(|&unit| problem.units[unit].width).sum())
            .collect();
        let total = f64::from(widths.iter().sum::<i32>());
        let mut lines = vec![Vec::new(); rows];
        let mut passed = 0.0;
        for (id, &width) in widths.iter().enumerate() {
            let width = f64::from(width);
            let row = ((passed + width / 2.0) / total * rows as f64).floor() as usize;
            lines[row.min(rows - 1)].push(id);
            passed += width;
        }
        for line in lines.iter_mut().skip(1).step_by(2) {
            line.reverse();
        }
        State {
            order: Placement {
                rows: lines,
                flipped: vec![false; problem.machines.len()],
                swapped: vec![false; problem.units.len()],
                pad_left: 1,
                pad_right: 1,
                gaps: vec![0; problem.units.len()],
                beacon_rows: None,
            },
            groups: Rc::new(groups),
        }
    }
}

/// `Math.round(part * size / parts)`.
fn share(part: usize, size: usize, parts: usize) -> usize {
    ((part * size) as f64 / parts as f64 + 0.5).floor() as usize
}

fn group_units(problem: &Problem, size: usize) -> Vec<Vec<usize>> {
    // Units are alike when their machines have the same recipe and the same nets.
    let alike = |a: usize, b: usize| {
        let (a, b) = (&problem.units[a].machines, &problem.units[b].machines);
        a.len() == b.len()
            && a.iter().zip(b).all(|(&a, &b)| {
                let (a, b) = (problem.kind(a), problem.kind(b));
                a.id == b.id
                    && a.solids.len() == b.solids.len()
                    && a.solids.iter().zip(&b.solids).all(|(a, b)| a.net == b.net)
            })
    };
    let mut kinds: Vec<Vec<usize>> = Vec::new();
    for unit in 0..problem.units.len() {
        match kinds.iter_mut().find(|units| alike(units[0], unit)) {
            Some(units) => units.push(unit),
            None => kinds.push(vec![unit]),
        }
    }
    let mut groups = Vec::new();
    for units in kinds {
        let parts = if problem.units[units[0]].direct.is_some() {
            units.len()
        } else {
            units.len().div_ceil(size)
        };
        for part in 0..parts {
            let (from, to) = (
                share(part, units.len(), parts),
                share(part + 1, units.len(), parts),
            );
            groups.push(units[from..to].to_vec());
        }
    }
    groups
}

/// Random move of the placement (`placementMoves`): swap, transfer, turn of a row, margins, turn of a group, mirror.
pub struct Moves<'a> {
    problem: &'a Problem,
    turnable: Vec<usize>,
    directs: Vec<usize>,
}

impl<'a> Moves<'a> {
    pub fn new(problem: &'a Problem) -> Moves<'a> {
        let tall = problem.units.iter().any(|unit| unit.height > 3);
        let turns = |&machine: &usize| {
            let kind = problem.kind(machine);
            kind.rotatable && !kind.fluids.is_empty()
        };
        let units = 0..problem.units.len();
        Moves {
            problem,
            turnable: units
                .clone()
                .filter(|&unit| tall || problem.units[unit].machines.iter().any(turns))
                .collect(),
            directs: units
                .filter(|&unit| problem.units[unit].direct.is_some())
                .collect(),
        }
    }

    pub fn apply(&self, state: &mut State, random: &mut Random) {
        // Rows of machines: the only ones that units move between.
        let mut lines = [0; MAX_ROWS];
        let mut count = 0;
        for row in 0..state.order.rows.len() {
            if !state.is_band(row) {
                lines[count] = row;
                count += 1;
            }
        }
        let lines = &lines[..count];
        let line = |random: &mut Random| lines[random.pick(lines.len())];
        let order = &mut state.order;
        let rows = &mut order.rows;
        let spot = |rows: &[Vec<usize>], random: &mut Random| {
            let row = line(random);
            (row, random.pick(rows[row].len().max(1)))
        };
        let roll = random.draw();
        if roll < 0.36 {
            let a = spot(rows, random);
            let b = spot(rows, random);
            let (Some(&x), Some(&y)) = (rows[a.0].get(a.1), rows[b.0].get(b.1)) else {
                return;
            };
            rows[a.0][a.1] = y;
            rows[b.0][b.1] = x;
        } else if roll < 0.72 {
            let a = spot(rows, random);
            if rows[a.0].is_empty() {
                return;
            }
            let id = rows[a.0].remove(a.1);
            let row = if random.draw() < 0.4 {
                a.0
            } else {
                line(random)
            };
            let to = random.pick(rows[row].len() + 1);
            rows[row].insert(to, id);
        } else if roll < 0.78 {
            let a = spot(rows, random);
            let count = 2 + random.pick(3);
            let end = (a.1 + count).min(rows[a.0].len());
            let mut block: Vec<usize> = rows[a.0].drain(a.1.min(end)..end).collect();
            let row = line(random);
            if random.draw() < 0.5 {
                block.reverse();
            }
            let to = random.pick(rows[row].len() + 1);
            rows[row].splice(to..to, block);
        } else if roll < 0.81 {
            let row = line(random);
            rows[row].reverse();
        } else if roll < 0.85 {
            let (a, b) = (line(random), line(random));
            rows.swap(a, b);
        } else if roll < 0.89 {
            // The outer machine at a row of beacons needs beacons beyond the edge of its row.
            let pads = if order.beacon_rows.is_some() { 7 } else { 4 };
            if random.draw() < 0.5 {
                order.pad_left = random.pick(pads) as i32;
            } else {
                order.pad_right = random.pick(pads) as i32;
            }
        } else if roll < 0.97 && !self.turnable.is_empty() {
            // The whole group turns, so that equal ports stay on one face.
            let unit = self.turnable[random.pick(self.turnable.len())];
            let group = state.groups.iter().find(|units| units.contains(&unit));
            for &unit in group.expect("every unit is in a group") {
                for &machine in &self.problem.units[unit].machines {
                    order.flipped[machine] = !order.flipped[machine];
                }
            }
        } else if !self.directs.is_empty() {
            let unit = self.directs[random.pick(self.directs.len())];
            order.swapped[unit] = !order.swapped[unit];
        }
    }
}
