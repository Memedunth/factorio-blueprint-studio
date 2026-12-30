//! Spatial beacon/module effects (`productionEffects.ts`) and per-machine rate computation.

use std::collections::HashMap;

use crate::format::{
    BeaconInput, BlueprintInput, EntityInput, FLAG_HAS_CRAFTING_SPEED, FLAG_HAS_MODULE_SLOTS,
    FLAG_IS_FURNACE, FLAG_IS_LAB, FLAG_RETAINS,
};

/// Ordered sparse `(item_id, rate)` vector preserving JS `Map` insertion order.
#[derive(Clone, Debug, Default)]
pub struct Rates {
    pub entries: Entries,
}

/// Storage of [`Rates`]: a slice of `(item_id, rate)` in insertion order. Most belt lanes and machines carry one item,
/// and the lane simulation keeps several `Rates` per belt tile, so an empty or single-entry list stays inline and
/// only the second entry moves the list to the heap. Order and values are those of a `Vec`.
#[derive(Clone, Debug, Default)]
pub enum Entries {
    #[default]
    Empty,
    One((usize, f64)),
    Many(Vec<(usize, f64)>),
}

impl Entries {
    pub fn push(&mut self, entry: (usize, f64)) {
        match self {
            Entries::Empty => *self = Entries::One(entry),
            Entries::One(first) => *self = Entries::Many(vec![*first, entry]),
            Entries::Many(list) => list.push(entry),
        }
    }

    pub fn clear(&mut self) {
        match self {
            Entries::Many(list) => list.clear(),
            _ => *self = Entries::Empty,
        }
    }

    pub fn remove(&mut self, index: usize) -> (usize, f64) {
        match self {
            Entries::Many(list) => list.remove(index),
            _ => {
                let removed = self[index];
                *self = Entries::Empty;
                removed
            }
        }
    }
}

impl std::ops::Deref for Entries {
    type Target = [(usize, f64)];

    fn deref(&self) -> &Self::Target {
        match self {
            Entries::Empty => &[],
            Entries::One(entry) => std::slice::from_ref(entry),
            Entries::Many(list) => list,
        }
    }
}

impl std::ops::DerefMut for Entries {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Entries::Empty => &mut [],
            Entries::One(entry) => std::slice::from_mut(entry),
            Entries::Many(list) => list,
        }
    }
}

impl<'a> IntoIterator for &'a Entries {
    type Item = &'a (usize, f64);
    type IntoIter = std::slice::Iter<'a, (usize, f64)>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<'a> IntoIterator for &'a mut Entries {
    type Item = &'a mut (usize, f64);
    type IntoIter = std::slice::IterMut<'a, (usize, f64)>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter_mut()
    }
}

impl Rates {
    pub fn get(&self, item_id: usize) -> f64 {
        for &(id, rate) in &self.entries {
            if id == item_id {
                return rate;
            }
        }
        0.0
    }

    pub fn contains(&self, item_id: usize) -> bool {
        self.entries.iter().any(|&(id, _)| id == item_id)
    }

    pub fn add(&mut self, item_id: usize, rate: f64) {
        if rate <= 0.0 || rate.is_nan() {
            return;
        }
        for (id, v) in &mut self.entries {
            if *id == item_id {
                *v += rate;
                return;
            }
        }
        self.entries.push((item_id, rate));
    }

    pub fn set(&mut self, item_id: usize, rate: f64) {
        for (id, v) in &mut self.entries {
            if *id == item_id {
                *v = rate;
                return;
            }
        }
        self.entries.push((item_id, rate));
    }

    pub fn total(&self) -> f64 {
        let mut sum = 0.0;
        for &(_, v) in &self.entries {
            sum += v;
        }
        sum
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn remove(&mut self, item_id: usize) {
        if let Some(pos) = self.entries.iter().position(|&(id, _)| id == item_id) {
            self.entries.remove(pos);
        }
    }
}

#[inline]
pub fn productive_amount(amount: f64, ignored: f64, productivity: f64) -> f64 {
    amount + (amount - ignored).max(0.0) * productivity.min(3.0)
}

#[inline]
pub(crate) fn beacon_transmission(b: &BeaconInput, count: usize) -> f64 {
    if count == 0 {
        return 0.0;
    }
    let denom = if (b.diminishing_exponent - 0.5).abs() == 0.0 {
        (count as f64).sqrt()
    } else {
        (count as f64).powf(b.diminishing_exponent)
    };
    b.distribution_effectivity / denom
}

/// Beacons by the squares of tiles their areas touch, so that a machine asks only the beacons around it.
pub struct BeaconIndex<'a> {
    beacons: &'a [BeaconInput],
    squares: HashMap<(i32, i32), Vec<usize>>,
    /// Areas too large for the squares; every machine asks them.
    wide: Vec<usize>,
}

impl<'a> BeaconIndex<'a> {
    /// Side of a square in tiles: the areas of the game's beacons touch one to four of them.
    const SIDE: i32 = 32;
    const MAX_SQUARES: i64 = 64;

    pub fn new(beacons: &'a [BeaconInput]) -> Self {
        let mut index = Self {
            beacons,
            squares: HashMap::new(),
            wide: Vec::new(),
        };
        for (at, b) in beacons.iter().enumerate() {
            match Self::squares_of(b.left, b.top, b.right, b.bottom) {
                Some(squares) => {
                    for square in squares {
                        index.squares.entry(square).or_default().push(at);
                    }
                }
                None => index.wide.push(at),
            }
        }
        index
    }

    /// Squares of the tiles `[left, right) × [top, bottom)`, or `None` when there are too many of them.
    fn squares_of(
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    ) -> Option<impl Iterator<Item = (i32, i32)>> {
        let span = |from: i32, to: i32| {
            let last = to.saturating_sub(1).max(from);
            from.div_euclid(Self::SIDE)..=last.div_euclid(Self::SIDE)
        };
        let (columns, rows) = (span(left, right), span(top, bottom));
        let count = |r: &std::ops::RangeInclusive<i32>| *r.end() as i64 - *r.start() as i64 + 1;
        (count(&columns) * count(&rows) <= Self::MAX_SQUARES)
            .then(|| columns.flat_map(move |x| rows.clone().map(move |y| (x, y))))
    }

    /// The beacons whose area covers a tile of the entity, in the order of the input.
    pub fn covering(&self, e: &EntityInput) -> Vec<&'a BeaconInput> {
        if self.beacons.is_empty() {
            return Vec::new();
        }
        let (right, bottom) = (e.tx + e.width, e.ty + e.height);
        let covers =
            |b: &BeaconInput| e.tx < b.right && right > b.left && e.ty < b.bottom && bottom > b.top;
        let Some(squares) = Self::squares_of(e.tx, e.ty, right, bottom) else {
            return self.beacons.iter().filter(|b| covers(b)).collect();
        };
        let mut found: Vec<usize> = squares
            .filter_map(|square| self.squares.get(&square))
            .flatten()
            .chain(&self.wide)
            .copied()
            .filter(|&at| covers(&self.beacons[at]))
            .collect();
        found.sort_unstable();
        found.dedup();
        found.into_iter().map(|at| &self.beacons[at]).collect()
    }
}

pub fn entity_effects(entity: &EntityInput, beacons: &BeaconIndex<'_>) -> (f64, f64) {
    let mut speed = entity.own_speed_bonus;
    let productivity = entity.own_prod_bonus.min(3.0);
    if (entity.flags & FLAG_HAS_MODULE_SLOTS) != 0 {
        let covering = beacons.covering(entity);
        let count = covering.len();
        for b in covering {
            let transmission = beacon_transmission(b, count);
            speed += b.transmitted_speed * transmission;
        }
    }
    let crafting_speed = entity.base_crafting_speed * (1.0 + speed).max(0.2);
    (crafting_speed, productivity)
}

/// Entities of every validation domain, each list in `bp.entities` order. A domain holds the entities whose ID is in
/// `[first_entity_id, first_entity_id + entity_count)`; a negative count means the whole blueprint. One sort of the
/// entity IDs serves every domain, instead of a pass over all entities per domain.
pub fn domains_entities(bp: &BlueprintInput) -> Vec<Vec<usize>> {
    let mut by_id: Vec<(i32, usize)> = Vec::new();
    if bp.domains.iter().any(|d| d.entity_count >= 0) {
        by_id = bp
            .entities
            .iter()
            .enumerate()
            .map(|(idx, e)| (e.id, idx))
            .collect();
        by_id.sort_unstable();
    }
    bp.domains
        .iter()
        .map(|d| {
            if d.entity_count < 0 {
                return (0..bp.entities.len()).collect();
            }
            let start = d.first_entity_id;
            let end = start + d.entity_count;
            let from = by_id.partition_point(|&(id, _)| id < start);
            let to = by_id.partition_point(|&(id, _)| id < end).max(from);
            let mut out: Vec<usize> = by_id[from..to].iter().map(|&(_, idx)| idx).collect();
            out.sort_unstable();
            out
        })
        .collect()
}

pub fn resolve_machine_recipe(
    entity: &EntityInput,
    furnace_recipe: i32,
    lab_recipe: i32,
) -> Option<usize> {
    if (entity.flags & FLAG_HAS_CRAFTING_SPEED) == 0 {
        return None;
    }
    let rid = if entity.recipe_id >= 0 {
        entity.recipe_id
    } else if (entity.flags & FLAG_IS_FURNACE) != 0 {
        furnace_recipe
    } else if (entity.flags & FLAG_IS_LAB) != 0 {
        lab_recipe
    } else {
        -1
    };
    if rid < 0 {
        None
    } else {
        Some(rid as usize)
    }
}

#[inline]
pub fn entity_retains(entity: &EntityInput) -> bool {
    (entity.flags & FLAG_RETAINS) != 0
}

#[cfg(test)]
mod tests {
    use super::{BeaconIndex, BeaconInput};
    use crate::format::{CardinalDir, EntityInput, EntityRole};

    #[test]
    fn the_index_gives_the_beacons_of_a_direct_scan_in_its_order() {
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut next = |below: i32| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            ((state >> 11) % below as u64) as i32
        };
        let (mut covered, mut free) = (0, 0);
        for round in 0..200 {
            let spread = [40, 300, 3_000][round % 3];
            let mut beacons: Vec<BeaconInput> = Vec::new();
            for _ in 0..next(120) {
                let (left, top) = (next(spread) - spread / 2, next(spread) - spread / 2);
                // Now and then an area of hundreds of tiles, an empty one or a repeated one.
                let side = [9, 9, 9, 15, 0, 700][next(6) as usize];
                let copies = 1 + next(2);
                for _ in 0..copies {
                    beacons.push(BeaconInput {
                        left,
                        top,
                        right: left + side,
                        bottom: top + side,
                        distribution_effectivity: 1.0,
                        diminishing_exponent: 0.5,
                        transmitted_speed: 0.5,
                    });
                }
            }
            let index = BeaconIndex::new(&beacons);
            for _ in 0..200 {
                let size = [1, 3, 4, 400][next(4) as usize];
                let e = EntityInput {
                    tx: next(spread) - spread / 2,
                    ty: next(spread) - spread / 2,
                    width: size,
                    height: size,
                    id: 1,
                    dir: CardinalDir::N,
                    role: EntityRole::Other,
                    proto_key: 0,
                    aux0: 0,
                    aux1: 0,
                    aux2: 0,
                    recipe_id: -1,
                    flags: 0,
                    belt_capacity: 0.0,
                    belt_ips: 0.0,
                    direct_ips: 0.0,
                    base_crafting_speed: 1.0,
                    own_speed_bonus: 0.0,
                    own_prod_bonus: 0.0,
                    fuel_per_sec: 0.0,
                };
                let expected: Vec<*const BeaconInput> = beacons
                    .iter()
                    .filter(|b| {
                        e.tx < b.right
                            && e.tx + e.width > b.left
                            && e.ty < b.bottom
                            && e.ty + e.height > b.top
                    })
                    .map(std::ptr::from_ref)
                    .collect();
                let found: Vec<*const BeaconInput> = index
                    .covering(&e)
                    .into_iter()
                    .map(std::ptr::from_ref)
                    .collect();
                assert_eq!(found, expected);
                if expected.is_empty() {
                    free += 1;
                } else {
                    covered += 1;
                }
            }
        }
        assert!(
            covered > 1_000 && free > 1_000,
            "{covered} covered, {free} free"
        );
    }

    /// Beacons in a growing field: a machine asks only those around it, however many there are.
    #[test]
    fn a_machine_asks_as_many_beacons_in_a_large_field_as_in_a_small_one() {
        let asked = |side: i32| {
            let beacons: Vec<BeaconInput> = (0..side * side)
                .map(|at| {
                    let (left, top) = (at % side * 9, at / side * 9);
                    BeaconInput {
                        left,
                        top,
                        right: left + 9,
                        bottom: top + 9,
                        distribution_effectivity: 1.0,
                        diminishing_exponent: 0.5,
                        transmitted_speed: 0.5,
                    }
                })
                .collect();
            let index = BeaconIndex::new(&beacons);
            let fullest = index.squares.values().map(Vec::len).max();
            index.wide.len() + fullest.unwrap_or(0)
        };
        assert_eq!(asked(80), asked(20));
    }
}
