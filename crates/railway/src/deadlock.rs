//! Smallest set of trains that wait for each other for ever: port of `findDeadlock` of `trafficKernel.ts`.
//!
//! The search visits the same nodes in the same order as the TypeScript code, because the node limit is a part of the
//! answer. Sets of places and of blocks are bit sets. Pairs of trains, the most common deadlock, are tried before the
//! distances between all places are computed.

use crate::flow::{next_stop, read_problem, Route, Track};

/// Bit matrix: every row is a set.
struct Matrix {
    width: usize,
    words: Vec<u64>,
}

impl Matrix {
    fn new(rows: usize, columns: usize) -> Matrix {
        let width = columns.div_ceil(64);
        Matrix {
            width,
            words: vec![0; rows * width],
        }
    }

    fn row(&self, row: usize) -> &[u64] {
        &self.words[row * self.width..][..self.width]
    }

    fn row_mut(&mut self, row: usize) -> &mut [u64] {
        &mut self.words[row * self.width..][..self.width]
    }

    fn set(&mut self, row: usize, column: usize) {
        self.row_mut(row)[column / 64] |= 1 << (column % 64);
    }
}

fn add(set: &mut [u64], other: &[u64]) {
    for (word, &more) in set.iter_mut().zip(other) {
        *word |= more;
    }
}

/// Numbers above `after` in both sets, in order.
fn common_above<'a>(a: &'a [u64], b: &'a [u64], after: usize) -> impl Iterator<Item = usize> + 'a {
    let first = after / 64;
    let above = u64::MAX << (after % 64) << 1;
    (first..a.len()).flat_map(move |at| {
        let mut left = a[at] & b[at] & if at == first { above } else { u64::MAX };
        std::iter::from_fn(move || {
            (left != 0).then(|| {
                let bit = left.trailing_zeros() as usize;
                left &= left - 1;
                64 * at + bit
            })
        })
    })
}

/// Blocks of the area that a route visits strictly between two distances.
fn blocks_in(track: &Track, route: &Route, from: i64, to: i64, found: &mut Vec<u32>) {
    let visits = track.visits_of(route);
    found.clear();
    // Behind the exits the track is taken to clear sooner or later.
    found.extend(
        visits[..visits.len() - 1]
            .iter()
            .filter(|visit| i64::from(visit.enter) < to && i64::from(visit.leave) > from)
            .map(|visit| visit.block),
    );
}

const NO_WAY: u16 = u16::MAX;

enum Outcome {
    None,
    Found(Vec<u32>),
    Limit(usize),
}

struct Search {
    places: usize,
    /// For every place the places of the trains that it may wait for, and the other way round.
    waits_for: Matrix,
    waited_by: Matrix,
    /// Blocks that a train at the place holds.
    holds: Matrix,
    nodes: i64,
    node_limit: i64,
}

impl Search {
    /// Counts a visited place. False when the limit is passed.
    fn count(&mut self) -> bool {
        self.nodes += 1;
        self.nodes <= self.node_limit
    }

    /// The first pass of the deepening when there are two places that wait for each other. Returns nothing when no
    /// such pair is compatible.
    fn pairs(&mut self) -> Option<Outcome> {
        for start in 0..self.places {
            let waits = self.waits_for.row(start);
            let back = self.waited_by.row(start);
            let others: Vec<usize> = common_above(waits, back, start).collect();
            if others.is_empty() {
                continue;
            }
            if !self.count() {
                return Some(Outcome::Limit(2));
            }
            for other in others {
                if !self.count() {
                    return Some(Outcome::Limit(2));
                }
                let mut held = self.holds.row(start).iter().zip(self.holds.row(other));
                if held.all(|(a, b)| a & b == 0) {
                    return Some(Outcome::Found(vec![start as u32, other as u32]));
                }
            }
        }
        None
    }

    /// Trains on the shortest way of waiting from every place to `target` through places above it, and the length of
    /// the shortest cycle through `target` (0 — there is none). A lower bound: nobody looks at compatibility here.
    fn steps_to(&self, target: usize, steps: &mut [u16], sets: &mut [Vec<u64>; 3]) -> u16 {
        let [unseen, layer, next] = sets;
        let width = self.waits_for.width;
        let first = target / 64;
        for set in [&mut *unseen, &mut *layer, &mut *next] {
            set.clear();
            set.resize(width, 0);
        }
        unseen[first..].fill(u64::MAX);
        unseen[first] = u64::MAX << (target % 64) << 1;
        steps.fill(NO_WAY);
        steps[target] = 0;
        let waits = self.waits_for.row(target);
        let mut shortest = 0;
        layer[first] |= 1 << (target % 64);
        for distance in 1.. {
            next[first..].fill(0);
            for (at, &word) in layer.iter().enumerate().skip(first) {
                let mut left = word;
                while left != 0 {
                    let place = 64 * at + left.trailing_zeros() as usize;
                    left &= left - 1;
                    add(&mut next[first..], &self.waited_by.row(place)[first..]);
                }
            }
            let mut any = 0;
            for at in first..width {
                next[at] &= unseen[at];
                unseen[at] &= !next[at];
                any |= next[at];
                if shortest == 0 && next[at] & waits[at] != 0 {
                    shortest = distance + 1;
                }
                let mut left = next[at];
                while left != 0 {
                    steps[64 * at + left.trailing_zeros() as usize] = distance;
                    left &= left - 1;
                }
            }
            if any == 0 {
                break;
            }
            std::mem::swap(layer, next);
        }
        shortest
    }

    /// Iterative deepening: the first compatible cycle found is the smallest one. `W` is the width of `holds`.
    fn run<const W: usize>(&mut self) -> Outcome {
        let count = self.places;
        let paired = (0..count).any(|place| {
            common_above(self.waits_for.row(place), self.waited_by.row(place), place)
                .next()
                .is_some()
        });
        if paired {
            if let Some(outcome) = self.pairs() {
                return outcome;
            }
        }
        let mut steps = vec![0u16; count * count];
        let mut sets = [const { Vec::new() }; 3];
        let shortest_from: Vec<u16> = (0..count)
            .map(|target| self.steps_to(target, &mut steps[target * count..][..count], &mut sets))
            .collect();
        let Some(&first_size) = shortest_from.iter().filter(|&&size| size > 0).min() else {
            return Outcome::None;
        };
        let mut first_size = usize::from(first_size);
        let waits: Vec<Vec<u32>> = (0..count)
            .map(|place| {
                let row = self.waits_for.row(place);
                // The lowest place is never above another one.
                common_above(row, row, 0)
                    .map(|other| other as u32)
                    .collect()
            })
            .collect();
        if paired {
            // What the first pass has left out: is there anything longer than two trains?
            let more = (0..count).any(|start| {
                let row = &steps[start * count..][..count];
                shortest_from[start] > 2
                    || shortest_from[start] == 2
                        && waits[start].iter().any(|&other| {
                            other as usize > start && (2..NO_WAY).contains(&row[other as usize])
                        })
            });
            if !more {
                return Outcome::None;
            }
            first_size += 1;
        }
        struct Level<const W: usize> {
            place: u32,
            next: u32,
            taken: [u64; W],
        }
        let masks: Vec<[u64; W]> = (0..count)
            .map(|place| std::array::from_fn(|word| self.holds.row(place)[word]))
            .collect();
        let mut chain: Vec<Level<W>> = Vec::new();
        for size in first_size..=count {
            let mut more = false;
            for start in 0..count {
                let shortest = usize::from(shortest_from[start]);
                if shortest == 0 {
                    continue;
                }
                if shortest > size {
                    more = true;
                    continue;
                }
                if !self.count() {
                    return Outcome::Limit(size);
                }
                let steps = &steps[start * count..][..count];
                chain.clear();
                chain.push(Level {
                    place: start as u32,
                    next: 0,
                    taken: masks[start],
                });
                while let Some(top) = chain.last_mut() {
                    let Some(&other) = waits[top.place as usize].get(top.next as usize) else {
                        chain.pop();
                        continue;
                    };
                    top.next += 1;
                    // A cycle is found from its first place only. Shorter ones were tried with smaller sizes.
                    let way = steps[other as usize];
                    if other as usize <= start || way == NO_WAY {
                        continue;
                    }
                    let taken = top.taken;
                    let depth = chain.len();
                    if depth + usize::from(way) > size {
                        more = true;
                        continue;
                    }
                    if !self.count() {
                        return Outcome::Limit(size);
                    }
                    let mask = &masks[other as usize];
                    if (0..W).any(|word| taken[word] & mask[word] != 0) {
                        continue;
                    }
                    chain.push(Level {
                        place: other,
                        next: 0,
                        taken: std::array::from_fn(|word| taken[word] | mask[word]),
                    });
                    if chain.len() == size {
                        // One step back to the start, or the check of the distance would have refused the place.
                        return Outcome::Found(chain.iter().map(|level| level.place).collect());
                    }
                }
            }
            if !more {
                break;
            }
        }
        Outcome::None
    }
}

/// `findDeadlock` of `trafficKernel.ts`: `[status, trains, waiting places, (route, signal) x trains]`.
pub fn find_deadlock(problem: &[i32], params: &[i32]) -> Result<Vec<i32>, String> {
    let track = read_problem(problem)?;
    let &node_limit = params.first().ok_or("the node limit is missing")?;
    let mut places: Vec<(u32, u32)> = Vec::new();
    // Pairs (place, block).
    let mut held: Vec<(u32, u32)> = Vec::new();
    let mut needed: Vec<(u32, u32)> = Vec::new();
    let (mut holds, mut needs) = (Vec::new(), Vec::new());
    for (number, route) in track.routes.iter().enumerate() {
        let signals = track.signals_of(route);
        let mut k = next_stop(signals, 0);
        while k < signals.len() {
            let at = i64::from(signals[k].at);
            let stop = next_stop(signals, k);
            let until = signals
                .get(stop)
                .map_or(i64::from(route.length), |signal| i64::from(signal.at));
            let tail = at - i64::from(track.train_units);
            blocks_in(&track, route, tail, at, &mut holds);
            blocks_in(&track, route, at, until, &mut needs);
            needs.retain(|block| !holds.contains(block));
            let place = places.len() as u32;
            held.extend(holds.iter().map(|&block| (place, block)));
            needed.extend(needs.iter().map(|&block| (place, block)));
            places.push((number as u32, k as u32));
            k = stop;
        }
    }
    let count = places.len();
    if count >= usize::from(NO_WAY) {
        return Err(format!(
            "{count} places are too many for the deadlock search"
        ));
    }
    let answer = |status: i32, size: usize, cycle: &[u32]| {
        let mut words = vec![status, size as i32, count as i32];
        for &index in cycle {
            let (route, signal) = places[index as usize];
            words.extend([route as i32, signal as i32]);
        }
        Ok(words)
    };

    // Number only the blocks that somebody holds: nobody waits for the others, and the sets stay short.
    let mut number_of = vec![u32::MAX; track.blocks];
    let mut blocks = 0;
    for &(_, block) in &held {
        let number = &mut number_of[block as usize];
        if *number == u32::MAX {
            *number = blocks;
            blocks += 1;
        }
    }
    needed.retain(|&(_, block)| number_of[block as usize] != u32::MAX);
    for (_, block) in held.iter_mut().chain(&mut needed) {
        *block = number_of[*block as usize];
    }
    let blocks = blocks as usize;
    let width = match blocks {
        0..=64 => 1,
        65..=128 => 2,
        129..=256 => 4,
        257..=1024 => 16,
        1025..=8192 => 128,
        other => {
            return Err(format!(
                "{other} blocks are too many for the deadlock search"
            ))
        }
    };
    let mut holders = Matrix::new(blocks, count);
    let mut needers = Matrix::new(blocks, count);
    let mut search = Search {
        places: count,
        waits_for: Matrix::new(count, count),
        waited_by: Matrix::new(count, count),
        holds: Matrix::new(count, 64 * width),
        nodes: 0,
        node_limit: i64::from(node_limit),
    };
    for &(place, block) in &held {
        holders.set(block as usize, place as usize);
        search.holds.set(place as usize, block as usize);
    }
    for &(place, block) in &needed {
        needers.set(block as usize, place as usize);
        add(
            search.waits_for.row_mut(place as usize),
            holders.row(block as usize),
        );
    }
    for &(place, block) in &held {
        add(
            search.waited_by.row_mut(place as usize),
            needers.row(block as usize),
        );
    }
    let outcome = match width {
        1 => search.run::<1>(),
        2 => search.run::<2>(),
        4 => search.run::<4>(),
        16 => search.run::<16>(),
        _ => search.run::<128>(),
    };
    match outcome {
        Outcome::None => answer(0, 0, &[]),
        Outcome::Found(cycle) => answer(1, cycle.len(), &cycle),
        Outcome::Limit(size) => answer(2, size, &[]),
    }
}
