//! Placement and its geometry (`placeRows` of `packages/engine/src/rows/route.ts`).

use crate::json::{write_ints, Json};
use crate::moves::MAX_ROWS;
use crate::problem::Problem;
use std::fmt::Write;

/// Order of units in rows, turned machines, mirrored pairs, side margins and gaps (`Placement`).
#[derive(Debug, Default, PartialEq)]
pub struct Placement {
    pub rows: Vec<Vec<usize>>,
    /// By machine.
    pub flipped: Vec<bool>,
    /// By unit.
    pub swapped: Vec<bool>,
    pub pad_left: i32,
    pub pad_right: i32,
    /// Empty columns in front of a unit, by unit.
    pub gaps: Vec<i32>,
    /// Numbers of the rows of beacons, which hold no units; `None`: the placement never had such rows.
    pub beacon_rows: Option<Vec<usize>>,
}

impl Clone for Placement {
    fn clone(&self) -> Self {
        let mut copy = Placement::default();
        copy.clone_from(self);
        copy
    }

    /// Keeps the buffers of `self`: the search copies a placement on every move.
    fn clone_from(&mut self, other: &Self) {
        self.rows.clone_from(&other.rows);
        self.flipped.clone_from(&other.flipped);
        self.swapped.clone_from(&other.swapped);
        self.pad_left = other.pad_left;
        self.pad_right = other.pad_right;
        self.gaps.clone_from(&other.gaps);
        self.beacon_rows.clone_from(&other.beacon_rows);
    }
}

impl Placement {
    /// `StoredPlacement['placement']`: turned machines and mirrored units as lists of numbers.
    pub fn from_json(json: &Json, problem: &Problem) -> Result<Placement, String> {
        let index = |value: i32, size: usize| {
            usize::try_from(value)
                .ok()
                .filter(|&index| index < size)
                .ok_or_else(|| "the placement does not match the problem".to_string())
        };
        let mut seen = vec![false; problem.units.len()];
        let mut rows = Vec::new();
        for row in json.list("rows")? {
            let mut units = Vec::new();
            for id in row.ints()? {
                let id = index(id, seen.len())?;
                if std::mem::replace(&mut seen[id], true) {
                    return Err(format!("unit {id} stands twice"));
                }
                units.push(id);
            }
            rows.push(units);
        }
        if rows.len() > MAX_ROWS / 2 - 1 {
            return Err(format!("{} rows", rows.len()));
        }
        // An empty row is fine: a stored layout may keep one as a wider gap between channels.
        if seen.contains(&false) {
            return Err("the placement misses units".into());
        }
        let flags = |name: &str, size: usize| -> Result<Vec<bool>, String> {
            let mut flags = vec![false; size];
            for id in json.field(name)?.ints()? {
                flags[index(id, size)?] = true;
            }
            Ok(flags)
        };
        let mut gaps = match json.get("gaps") {
            Some(gaps) => gaps.ints()?,
            None => Vec::new(),
        };
        gaps.resize(problem.units.len(), 0);
        let beacon_rows = match json.get("beaconRows") {
            None => None,
            Some(list) => {
                let list: Vec<usize> = list
                    .ints()?
                    .into_iter()
                    .map(|row| index(row, rows.len()))
                    .collect::<Result<_, _>>()?;
                if problem.beacon_rows.is_none() || list.iter().any(|&row| !rows[row].is_empty()) {
                    return Err("a row of beacons holds machines or is not expected".into());
                }
                Some(list)
            }
        };
        Ok(Placement {
            rows,
            flipped: flags("flipped", problem.machines.len())?,
            swapped: flags("swapped", problem.units.len())?,
            pad_left: json.int("padLeft")?,
            pad_right: json.int("padRight")?,
            gaps,
            beacon_rows,
        })
    }

    /// The same layout as `packPlacement` writes.
    pub fn write_json(&self, out: &mut String) {
        out.push_str("{\"rows\":[");
        for (index, row) in self.rows.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            write_ints(out, row);
        }
        let set = |flags: &[bool]| -> Vec<usize> {
            (0..flags.len()).filter(|&index| flags[index]).collect()
        };
        out.push_str("],\"flipped\":");
        write_ints(out, set(&self.flipped));
        out.push_str(",\"swapped\":");
        write_ints(out, set(&self.swapped));
        let _ = write!(
            out,
            ",\"padLeft\":{},\"padRight\":{}",
            self.pad_left, self.pad_right
        );
        if self.gaps.iter().any(|&gap| gap != 0) {
            out.push_str(",\"gaps\":");
            write_ints(out, &self.gaps);
        }
        if let Some(rows) = self.beacon_rows.as_ref().filter(|rows| !rows.is_empty()) {
            out.push_str(",\"beaconRows\":");
            write_ints(out, rows);
        }
        out.push('}');
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Placed {
    pub row: i32,
    pub x: i32,
    /// Shift from the top of the row.
    pub dy: i32,
}

#[derive(Clone, Debug, Default)]
pub struct Geometry {
    pub width: i32,
    /// By machine.
    pub machines: Vec<Placed>,
    pub row_heights: Vec<i32>,
    /// `(row, x)`.
    pub beacons: Vec<(i32, i32)>,
    /// Column of a direct hand-over: `(row, x, unit)`.
    pub directs: Vec<(i32, i32, usize)>,
    /// 64-bit words per row in `free`.
    pub words: usize,
    /// Columns of a row without machines, as bits: underground crossings go there.
    pub free: Vec<u64>,
    /// Row -> whether it is a row of beacons; empty when the problem has no such rows. Their beacons stand after the
    /// paths (`bands.rs`), so all their columns are in `free`.
    pub bands: Vec<bool>,
}

/// What stands at the end of the row built so far.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tail {
    Start,
    Beaconed,
    Machine,
}

impl Geometry {
    #[inline]
    pub fn is_free(&self, row: usize, x: i32) -> bool {
        self.free[row * self.words + (x as usize >> 6)] >> (x & 63) & 1 == 1
    }

    /// Fills `self` from the placement. One beacon stands between two machines and every machine sees exactly one; a
    /// chain of direct hand-overs has one on both ends.
    pub fn place(&mut self, problem: &Problem, placement: &Placement) {
        self.machines.clear();
        self.machines
            .resize(problem.machines.len(), Placed::default());
        self.row_heights.clear();
        self.beacons.clear();
        self.directs.clear();
        self.bands.clear();
        if problem.beacon_rows.is_some() {
            self.bands.resize(placement.rows.len(), false);
            for &row in placement.beacon_rows.iter().flatten() {
                self.bands[row] = true;
            }
        }
        let mut widest = 0;
        for (row, units) in placement.rows.iter().enumerate() {
            widest = widest.max(self.place_row(problem, placement, row as i32, units));
        }
        self.width = widest + placement.pad_right;
        self.words = (self.width as usize).div_ceil(64);
        self.free.clear();
        for _ in &placement.rows {
            for word in 0..self.words {
                let left = self.width as usize - 64 * word;
                self.free.push(if left >= 64 {
                    u64::MAX
                } else {
                    (1 << left) - 1
                });
            }
        }
        for (machine, placed) in self.machines.iter().enumerate() {
            for x in placed.x..placed.x + problem.kind(machine).width {
                self.free[placed.row as usize * self.words + (x as usize >> 6)] &= !(1 << (x & 63));
            }
        }
    }

    /// Whether the row next to a channel is a row of beacons.
    #[inline]
    fn is_band(&self, row: usize) -> bool {
        self.bands.get(row).copied().unwrap_or(false)
    }

    /// Rows of arms above and below the tracks of a channel and its least number of tracks (`channelFrame`).
    #[inline]
    fn frame(&self, channel: usize, busy: bool) -> (i32, i32, i32) {
        let last = self.row_heights.len();
        let outer = channel == 0 || channel == last;
        if outer && !busy {
            return (0, 0, 0);
        }
        let over = channel > 0 && self.is_band(channel - 1);
        let under = self.is_band(channel);
        // An empty channel at beacons vanishes: machines stand right at them.
        if !busy && (over || under) {
            return (0, 0, 0);
        }
        (
            i32::from(channel > 0 && !over),
            i32::from(channel < last && !under),
            i32::from(!outer && !over && !under),
        )
    }

    /// Tiles from the top of a channel to its first track.
    #[inline]
    pub fn lead(&self, channel: usize, busy: bool) -> i32 {
        self.frame(channel, busy).0
    }

    /// `channelHeight`.
    #[inline]
    pub fn channel_height(&self, channel: usize, busy: bool, tracks: i32) -> i32 {
        let (above, below, least) = self.frame(channel, busy);
        above + below + if busy { tracks.max(least) } else { least }
    }

    /// Row of machines with a beacon between them; returns the first column after it.
    fn place_row(
        &mut self,
        problem: &Problem,
        placement: &Placement,
        row: i32,
        units: &[usize],
    ) -> i32 {
        let at = row as usize;
        let band = self.is_band(at);
        // Whether beacons stand between the machines of this row.
        let inline = match &problem.beacon_rows {
            None => !problem.beaconless,
            Some(rows) => {
                rows.inline && !band && !self.is_band(at + 1) && !(at > 0 && self.is_band(at - 1))
            }
        };
        // The row is not lower than the beacon that stands in it.
        let least = if inline || band {
            problem.beacon_height
        } else {
            0
        };
        let height = units
            .iter()
            .fold(least, |most, &id| most.max(problem.units[id].height));
        self.row_heights.push(height);
        let mut x = placement.pad_left;
        let mut tail = Tail::Start;
        for &id in units {
            let unit = &problem.units[id];
            x += placement.gaps[id];
            let served = tail == Tail::Beaconed;
            if unit.direct.is_some() && !served && inline {
                if tail == Tail::Machine {
                    x += problem.beacon_width;
                }
                self.beacons.push((row, x));
                x += problem.beacon_width;
            }
            let count = unit.machines.len();
            for index in 0..count {
                let machine = unit.machines[if placement.swapped[id] {
                    count - 1 - index
                } else {
                    index
                }];
                let kind = problem.kind(machine);
                if index > 0 {
                    self.directs.push((row, x, id));
                    x += 1;
                }
                let dy = if placement.flipped[machine] {
                    height - kind.height
                } else {
                    0
                };
                self.machines[machine] = Placed { row, x, dy };
                x += kind.width;
            }
            tail = Tail::Machine;
            if (unit.direct.is_some() || !served) && inline {
                self.beacons.push((row, x));
                x += problem.beacon_width;
                tail = Tail::Beaconed;
            }
        }
        x
    }
}
