//! Beacons of the rows of beacons (`placeBeaconRows` of `packages/engine/src/rows/beaconRows.ts`). A crossing under such
//! a row has its mouths in the row itself, in a column without a beacon, so beacons stand after the paths: in solid runs
//! between the columns of crossings.

use crate::geometry::Geometry;
use crate::problem::Problem;

/// Solid run of beacons: its first column and their number.
#[derive(Clone, Copy, Debug)]
struct Run {
    row: usize,
    x: i32,
    count: i32,
}

/// A beacon serves a machine when its left column lies in `[lo, hi]`.
#[derive(Clone, Copy, Debug)]
struct Sight {
    row: usize,
    machine: usize,
    lo: i32,
    hi: i32,
}

/// Beacons of a run in sight of a machine.
fn seen(x: i32, count: i32, sight: &Sight, pitch: i32) -> i32 {
    let last = (sight.hi - x).div_euclid(pitch).min(count - 1);
    let first = -(x - sight.lo).div_euclid(pitch);
    (last - first.max(0) + 1).max(0)
}

/// Buffers of one placing, kept between calls.
#[derive(Default)]
pub struct BeaconPlacer {
    /// By machine: beacons it still lacks; below zero — seen beyond the need.
    left: Vec<i32>,
    sights: Vec<Sight>,
    runs: Vec<Run>,
    crossed: Vec<(usize, i32)>,
}

impl BeaconPlacer {
    /// All beacons of the layout go to `out`; returns how many the machines lack together. Row after row, every free
    /// stretch takes the shift that gives machines the most of the beacons they still lack; outer beacons nobody needs
    /// are not placed.
    pub fn place(
        &mut self,
        problem: &Problem,
        geometry: &Geometry,
        row_y: &[i32],
        crossings: impl Iterator<Item = (usize, i32)>,
        out: &mut Vec<(i32, i32)>,
    ) -> i32 {
        let (pitch, height) = (problem.beacon_width, problem.beacon_height);
        let reach = problem.beacon_rows.map_or(0, |rows| rows.reach);
        out.clone_from(&geometry.beacons);
        self.left.clear();
        for (machine, placed) in geometry.machines.iter().enumerate() {
            let kind = problem.kind(machine);
            // A beacon in a row of machines serves only its own row.
            let own = geometry.beacons.iter().filter(|&&(row, x)| {
                row == placed.row
                    && x < placed.x + kind.width + reach
                    && x + pitch + reach > placed.x
            });
            self.left.push(kind.beacons - own.count() as i32);
        }
        self.crossed.clear();
        self.crossed
            .extend(crossings.filter(|&(row, _)| geometry.bands[row]));
        self.crossed.sort_unstable();
        self.crossed.dedup();
        self.sights.clear();
        self.runs.clear();
        for row in (0..geometry.bands.len()).filter(|&row| geometry.bands[row]) {
            let top = row_y[row];
            let first = self.sights.len();
            for (machine, placed) in geometry.machines.iter().enumerate() {
                let kind = problem.kind(machine);
                let y = row_y[placed.row as usize] + placed.dy;
                if kind.beacons == 0 || y >= top + height + reach || y + kind.height + reach <= top
                {
                    continue;
                }
                self.sights.push(Sight {
                    row,
                    machine,
                    lo: placed.x - reach - pitch + 1,
                    hi: placed.x + kind.width + reach - 1,
                });
            }
            let own = &self.sights[first..];
            if own.is_empty() {
                continue;
            }
            let crossed = self.crossed.iter().filter(|&&(at, _)| at == row);
            let mut from = 0;
            for to in crossed.map(|&(_, x)| x).chain([geometry.width]) {
                let count = (to - from).div_euclid(pitch);
                if count > 0 {
                    let mut best = (from, -1);
                    for x in from..=to - count * pitch {
                        let score = own
                            .iter()
                            .map(|sight| {
                                self.left[sight.machine]
                                    .min(seen(x, count, sight, pitch))
                                    .max(0)
                            })
                            .sum();
                        if score > best.1 {
                            best = (x, score);
                        }
                    }
                    self.runs.push(Run {
                        row,
                        x: best.0,
                        count,
                    });
                    for sight in own {
                        self.left[sight.machine] -= seen(best.0, count, sight, pitch);
                    }
                }
                from = to + 1;
            }
        }
        let mut start = 0;
        while start < self.runs.len() {
            let row = self.runs[start].row;
            let end = start + self.runs[start..].partition_point(|run| run.row == row);
            'left: for at in start..end {
                while self.runs[at].count > 0 {
                    if !self.spare(row, self.runs[at].x) {
                        break 'left;
                    }
                    self.runs[at].x += pitch;
                    self.runs[at].count -= 1;
                }
            }
            'right: for at in (start..end).rev() {
                while self.runs[at].count > 0 {
                    let Run { x, count, .. } = self.runs[at];
                    if !self.spare(row, x + (count - 1) * pitch) {
                        break 'right;
                    }
                    self.runs[at].count -= 1;
                }
            }
            start = end;
        }
        for run in &self.runs {
            out.extend((0..run.count).map(|index| (run.row as i32, run.x + index * pitch)));
        }
        self.left.iter().map(|&need| need.max(0)).sum()
    }

    /// Takes away the beacon at a column when every machine it serves sees more than it needs.
    fn spare(&mut self, row: usize, x: i32) -> bool {
        let served = |sight: &&Sight| sight.row == row && sight.lo <= x && x <= sight.hi;
        let left = &mut self.left;
        if self
            .sights
            .iter()
            .filter(served)
            .any(|sight| left[sight.machine] >= 0)
        {
            return false;
        }
        for sight in self.sights.iter().filter(served) {
            left[sight.machine] += 1;
        }
        true
    }
}
