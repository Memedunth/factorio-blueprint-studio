//! Choice of the signals by the flow model: port of `searchRailSignals` of `signalLayout.ts`.
//!
//! The search looks at the same choices in the same order as the TypeScript code, because the evaluation limit is a
//! part of the answer. A choice is a byte per place for the simulation and a packed bit set for the cache.

use crate::flow::{Motion, Simulator};
use crate::layout::{Layout, Scratch};

/// Next value of SplitMix64: fixed keys for the hash of a choice.
fn split_mix(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut value = *state;
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    value ^ (value >> 31)
}

/// Departures of every choice seen so far: open addressing over packed keys of `width` words.
struct Cache {
    width: usize,
    slots: Vec<u32>,
    hashes: Vec<u64>,
    keys: Vec<u64>,
    departed: Vec<i64>,
}

const EMPTY: u32 = u32::MAX;

impl Cache {
    fn new(width: usize) -> Cache {
        Cache {
            width,
            slots: vec![EMPTY; 1024],
            hashes: Vec::new(),
            keys: Vec::new(),
            departed: Vec::new(),
        }
    }

    /// The number of the choice, or the free slot for it.
    fn find(&self, key: &[u64], hash: u64) -> Result<usize, usize> {
        let mask = self.slots.len() - 1;
        let mut slot = hash as usize & mask;
        loop {
            let entry = self.slots[slot];
            if entry == EMPTY {
                return Err(slot);
            }
            let entry = entry as usize;
            if self.hashes[entry] == hash && self.keys[entry * self.width..][..self.width] == *key {
                return Ok(entry);
            }
            slot = (slot + 1) & mask;
        }
    }

    fn insert(&mut self, slot: usize, key: &[u64], hash: u64, departed: i64) {
        self.slots[slot] = self.hashes.len() as u32;
        self.hashes.push(hash);
        self.keys.extend_from_slice(key);
        self.departed.push(departed);
        if 2 * self.hashes.len() > self.slots.len() {
            let mask = 2 * self.slots.len() - 1;
            self.slots.clear();
            self.slots.resize(mask + 1, EMPTY);
            for (entry, &hash) in self.hashes.iter().enumerate() {
                let mut slot = hash as usize & mask;
                while self.slots[slot] != EMPTY {
                    slot = (slot + 1) & mask;
                }
                self.slots[slot] = entry as u32;
            }
        }
    }
}

struct Evaluator<'a> {
    layout: &'a Layout,
    motion: &'a Motion,
    price: i64,
    scratch: Scratch,
    simulator: Simulator,
    cache: Cache,
}

impl Evaluator<'_> {
    fn evaluations(&self) -> i64 {
        self.cache.hashes.len() as i64
    }

    /// Departures of every set, without the cache.
    fn flows(&mut self, chosen: &[u8]) -> Result<Vec<i64>, String> {
        let layout = self.layout;
        let mut flows = vec![0; layout.sets];
        if layout.build(chosen, &mut self.scratch).is_some() {
            let track = &self.scratch.track;
            self.simulator.prepare(track, self.motion)?;
            for (set, flow) in flows.iter_mut().enumerate() {
                let (status, _) = self
                    .simulator
                    .run(track, self.motion, |route| layout.weight(route, set));
                if status == 0 {
                    *flow = self
                        .simulator
                        .departures
                        .iter()
                        .map(|&n| i64::from(n))
                        .sum();
                }
            }
        }
        Ok(flows)
    }

    fn value(&mut self, choice: &Choice) -> Result<i64, String> {
        let departed = match self.cache.find(&choice.key, choice.hash) {
            Ok(entry) => self.cache.departed[entry],
            Err(slot) => {
                let departed = self.flows(&choice.chosen)?.iter().sum();
                self.cache.insert(slot, &choice.key, choice.hash, departed);
                departed
            }
        };
        Ok(departed - self.price * choice.count)
    }
}

#[derive(Clone)]
struct Choice {
    chosen: Vec<u8>,
    key: Vec<u64>,
    hash: u64,
    /// Chosen places, in all and by tile group.
    count: i64,
    by_group: Vec<u32>,
}

/// Changes one choice in place, so that a candidate costs no allocation.
struct Flipper {
    group_of: Vec<u32>,
    hash_of: Vec<u64>,
}

impl Flipper {
    fn flip(&self, choice: &mut Choice, place: u32) {
        let at = place as usize;
        let group = &mut choice.by_group[self.group_of[at] as usize];
        if choice.chosen[at] != 0 {
            choice.chosen[at] = 0;
            choice.count -= 1;
            *group -= 1;
        } else {
            choice.chosen[at] = 1;
            choice.count += 1;
            *group += 1;
        }
        choice.key[at / 64] ^= 1 << (at % 64);
        choice.hash ^= self.hash_of[at];
    }

    /// Whether another place of the same tile is taken.
    fn clashes(&self, choice: &Choice, place: u32) -> bool {
        let own = u32::from(choice.chosen[place as usize]);
        choice.by_group[self.group_of[place as usize] as usize] > own
    }
}

/// `searchRailSignals` of `signalLayout.ts`:
/// `[departures, evaluations, limit reached, departures x sets, chosen x places]`.
pub fn search_signals(layout_words: &[i32], params: &[i32]) -> Result<Vec<i32>, String> {
    let layout = Layout::read(layout_words)?;
    let &[seed, starts, first_start, price, limit, ref flow_params @ ..] = params else {
        return Err("search parameters end too early".into());
    };
    if starts <= 0 {
        return Err("the search needs at least one start".into());
    }
    let motion = Motion::new(flow_params)?;
    let places = &layout.places;
    let mut groups: Vec<i32> = places.iter().map(|place| place.group).collect();
    groups.sort_unstable();
    groups.dedup();
    let mut state = 0;
    let flipper = Flipper {
        group_of: places
            .iter()
            .map(|place| groups.binary_search(&place.group).expect("a known group") as u32)
            .collect(),
        hash_of: places.iter().map(|_| split_mix(&mut state)).collect(),
    };
    let width = places.len().div_ceil(64);
    // The border places, the beginning of every start.
    let mut border = Choice {
        chosen: vec![0; places.len()],
        key: vec![0; width],
        hash: 0,
        count: 0,
        by_group: vec![0; groups.len()],
    };
    let all: Vec<u32> = (0..places.len() as u32).collect();
    for &place in &all {
        if places[place as usize].start {
            flipper.flip(&mut border, place);
        }
    }
    let mut evaluator = Evaluator {
        layout: &layout,
        motion: &motion,
        price: i64::from(price),
        scratch: Scratch::default(),
        simulator: Simulator::default(),
        cache: Cache::new(width),
    };
    let limit = i64::from(limit);

    let mut best: Option<(Vec<u8>, i64)> = None;
    let mut stopped = false;
    for start in i64::from(first_start)..i64::from(first_start) + i64::from(starts) {
        if stopped {
            break;
        }
        let mut random = seed
            .wrapping_mul(69069)
            .wrapping_add((start as i32).wrapping_mul(362_437))
            & 0x7fff_ffff;
        let mut below = |count: usize| {
            random = random.wrapping_mul(1_103_515_245).wrapping_add(12345) & 0x7fff_ffff;
            (random >> 8) as usize % count
        };
        let mut order = all.clone();
        if start > 0 {
            for at in (1..order.len()).rev() {
                order.swap(at, below(at + 1));
            }
            order.truncate((order.len() * (5 + below(3))).div_ceil(8));
        }
        let mut choice = border.clone();
        for &place in &order {
            if choice.chosen[place as usize] == 0 {
                flipper.flip(&mut choice, place);
            }
        }
        // Places that share a tile exclude each other. Drop them one by one, each time the one whose loss costs least.
        loop {
            let mut next: Option<(u32, i64)> = None;
            for &place in &all {
                if choice.chosen[place as usize] == 0 || !flipper.clashes(&choice, place) {
                    continue;
                }
                flipper.flip(&mut choice, place);
                let candidate = evaluator.value(&choice)?;
                flipper.flip(&mut choice, place);
                if next.is_none_or(|(_, known)| candidate > known) {
                    next = Some((place, candidate));
                }
            }
            let Some((place, _)) = next else {
                break;
            };
            flipper.flip(&mut choice, place);
        }
        let mut value = evaluator.value(&choice)?;
        loop {
            // Best change of one place (the second one is absent) or of two.
            let mut next: Option<(u32, Option<u32>)> = None;
            let mut next_value = value;
            for &place in &all {
                if choice.chosen[place as usize] == 0 && flipper.clashes(&choice, place) {
                    continue;
                }
                // The count of evaluations only grows: after the first refusal all the others follow.
                if evaluator.evaluations() >= limit {
                    stopped = true;
                    break;
                }
                flipper.flip(&mut choice, place);
                let candidate = evaluator.value(&choice)?;
                flipper.flip(&mut choice, place);
                if candidate > next_value {
                    next = Some((place, None));
                    next_value = candidate;
                }
            }
            if next.is_none() && !stopped {
                'swaps: for &out in &all {
                    if choice.chosen[out as usize] == 0 {
                        continue;
                    }
                    flipper.flip(&mut choice, out);
                    for &place in &all {
                        if place == out
                            || choice.chosen[place as usize] != 0
                            || flipper.clashes(&choice, place)
                        {
                            continue;
                        }
                        if evaluator.evaluations() >= limit {
                            stopped = true;
                            flipper.flip(&mut choice, out);
                            break 'swaps;
                        }
                        flipper.flip(&mut choice, place);
                        let candidate = evaluator.value(&choice)?;
                        flipper.flip(&mut choice, place);
                        if candidate > next_value {
                            next = Some((out, Some(place)));
                            next_value = candidate;
                        }
                    }
                    flipper.flip(&mut choice, out);
                }
            }
            let Some((first, second)) = next else {
                break;
            };
            flipper.flip(&mut choice, first);
            if let Some(second) = second {
                flipper.flip(&mut choice, second);
            }
            value = next_value;
            if stopped {
                break;
            }
        }
        if best.as_ref().is_none_or(|&(_, known)| value > known) {
            best = Some((choice.chosen, value));
        }
    }
    let (chosen, _) = best.expect("at least one start");
    let evaluations = evaluator.evaluations();
    let flows = evaluator.flows(&chosen)?;
    let mut answer = vec![
        flows.iter().sum::<i64>() as i32,
        evaluations as i32,
        i32::from(stopped),
    ];
    answer.extend(flows.iter().map(|&flow| flow as i32));
    answer.extend(chosen.iter().map(|&taken| i32::from(taken)));
    Ok(answer)
}
