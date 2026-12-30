//! Traffic problem of a choice of signals: port of `readLayout`, `layoutProblem` and `railLayoutProblem` of
//! `signalLayout.ts` (contract: header comment of that file).

use crate::flow::{
    index, Route, Signal, Track, Visit, PROBLEM_HEADER, PROBLEM_MAGIC, PROBLEM_VERSION,
};

pub const LAYOUT_MAGIC: i32 = 0x5241_4c32;
pub const LAYOUT_VERSION: i32 = 2;
pub const LAYOUT_HEADER: usize = 12;

struct Words<'a> {
    words: &'a [i32],
    at: usize,
}

impl Words<'_> {
    fn next(&mut self) -> Result<i32, String> {
        let word = *self
            .words
            .get(self.at)
            .ok_or("the rail layout ends too early")?;
        self.at += 1;
        Ok(word)
    }

    fn below(&mut self, count: usize) -> Result<u32, String> {
        let word = self.next()?;
        match usize::try_from(word) {
            Ok(number) if number < count => Ok(word as u32),
            _ => Err(format!("{word} is not an index below {count}")),
        }
    }

    fn count(&mut self) -> Result<usize, String> {
        index(self.next()?)
    }
}

pub(crate) struct Place {
    pub group: i32,
    /// The search begins with a signal here.
    pub start: bool,
}

/// Places that guard one point: a range of `Layout::guards`.
type Guards = (u32, u32);

/// Rails that always lie in one block and follow each other on a path without a place between them.
struct Step {
    part: u32,
    length: i32,
    guards: Guards,
}

struct LayoutRoute {
    entry: u32,
    exit: u32,
    weights: Vec<i32>,
    steps: (u32, u32),
    exit_guards: Guards,
}

/// The fixed part of the problem. `part` is a set of rails that no choice separates.
pub(crate) struct Layout {
    parts: usize,
    joints: Vec<(u32, u32, Guards)>,
    guards: Vec<u32>,
    steps: Vec<Step>,
    routes: Vec<LayoutRoute>,
    pub places: Vec<Place>,
    entries: usize,
    exits: usize,
    train_units: i32,
    exit_block_units: i32,
    pub sets: usize,
}

fn find(parent: &mut [u32], mut index: u32) -> u32 {
    while parent[index as usize] != index {
        let up = parent[parent[index as usize] as usize];
        parent[index as usize] = up;
        index = up;
    }
    index
}

/// The root of a set is its smallest member, so numbers given to the roots in order do not depend on the joins.
fn join(parent: &mut [u32], a: u32, b: u32) {
    let (a, b) = (find(parent, a), find(parent, b));
    parent[a.max(b) as usize] = a.min(b);
}

/// Numbers the sets in the order of their first members. Returns the number of every member and of the sets.
fn number_sets(parent: &mut [u32], numbers: &mut Vec<u32>) -> u32 {
    let mut count = 0;
    numbers.clear();
    for index in 0..parent.len() as u32 {
        let root = find(parent, index);
        let number = if root == index {
            count += 1;
            count - 1
        } else {
            numbers[root as usize]
        };
        numbers.push(number);
    }
    count
}

/// Buffers for the traffic problem of a choice.
#[derive(Default)]
pub(crate) struct Scratch {
    parent: Vec<u32>,
    /// Block of every part.
    blocks: Vec<u32>,
    owner: Vec<u32>,
    chain: Vec<bool>,
    /// Distance from the border and place of every signal on every route.
    on_route: Vec<(i32, u32)>,
    pub track: Track,
}

impl Layout {
    pub fn read(words: &[i32]) -> Result<Layout, String> {
        if words.len() < LAYOUT_HEADER || words[0] != LAYOUT_MAGIC || words[1] != LAYOUT_VERSION {
            return Err("Not a rail layout".into());
        }
        let [rails, joint_count, overlap_count, place_count, route_count] =
            std::array::from_fn(|at| index(words[2 + at]));
        let (rails, place_count) = (rails?, place_count?);
        let sets = index(words[11])?;
        let (entries, exits) = (index(words[7])?, index(words[8])?);
        let mut input = Words {
            words,
            at: LAYOUT_HEADER,
        };
        let lengths = (0..rails)
            .map(|_| input.next())
            .collect::<Result<Vec<_>, _>>()?;
        if lengths.iter().any(|&length| length <= 0) {
            return Err("a rail has no length".into());
        }
        let mut guards = Vec::new();
        let mut take_guards = |input: &mut Words| -> Result<Guards, String> {
            let start = guards.len() as u32;
            for _ in 0..input.count()? {
                guards.push(input.below(place_count)?);
            }
            Ok((start, guards.len() as u32))
        };
        let mut parent: Vec<u32> = (0..rails as u32).collect();
        let mut joints = Vec::new();
        for _ in 0..joint_count? {
            let (a, b) = (input.below(rails)?, input.below(rails)?);
            let cutters = take_guards(&mut input)?;
            if cutters.0 == cutters.1 {
                join(&mut parent, a, b);
            } else {
                joints.push((a, b, cutters));
            }
        }
        for _ in 0..overlap_count? {
            let (a, b) = (input.below(rails)?, input.below(rails)?);
            join(&mut parent, a, b);
        }
        let mut part_of = Vec::new();
        let parts = number_sets(&mut parent, &mut part_of) as usize;
        for (a, b, _) in &mut joints {
            *a = part_of[*a as usize];
            *b = part_of[*b as usize];
        }
        joints.retain(|(a, b, _)| a != b);
        let places = (0..place_count)
            .map(|_| {
                Ok(Place {
                    group: input.next()?,
                    start: input.next()? == 1,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut steps: Vec<Step> = Vec::new();
        let mut routes = Vec::new();
        for _ in 0..route_count? {
            let entry = input.below(entries)?;
            let exit = input.below(exits)?;
            let weights = (0..sets)
                .map(|_| input.next())
                .collect::<Result<Vec<_>, _>>()?;
            let first = steps.len();
            for _ in 0..input.count()? {
                let rail = input.below(rails)? as usize;
                let guards = take_guards(&mut input)?;
                let (part, length) = (part_of[rail], lengths[rail]);
                match steps[first..].last_mut() {
                    Some(last) if last.part == part && guards.0 == guards.1 => {
                        last.length = last.length.wrapping_add(length);
                    }
                    _ => steps.push(Step {
                        part,
                        length,
                        guards,
                    }),
                }
            }
            routes.push(LayoutRoute {
                entry,
                exit,
                weights,
                steps: (first as u32, steps.len() as u32),
                exit_guards: take_guards(&mut input)?,
            });
        }
        Ok(Layout {
            parts,
            joints,
            guards,
            steps,
            routes,
            places,
            entries,
            exits,
            train_units: words[9],
            exit_block_units: words[10],
            sets,
        })
    }

    pub fn weight(&self, route: usize, set: usize) -> i32 {
        self.routes[route].weights.get(set).copied().unwrap_or(0)
    }

    /// The first chosen place that guards a point.
    fn guard(&self, guards: Guards, chosen: &[u8]) -> Option<u32> {
        self.guards[guards.0 as usize..guards.1 as usize]
            .iter()
            .copied()
            .find(|&place| chosen[place as usize] != 0)
    }

    fn steps_of(&self, route: &LayoutRoute) -> &[Step] {
        &self.steps[route.steps.0 as usize..route.steps.1 as usize]
    }

    /// Fills `scratch.track` (weights 0) and returns the number of blocks without the exits, or nothing when the
    /// choice leaves a route without protection. `chosen` has one byte per place. The last signal of a route is a
    /// rail signal, all others are chain signals.
    pub fn build(&self, chosen: &[u8], scratch: &mut Scratch) -> Option<u32> {
        let Scratch {
            parent,
            blocks,
            owner,
            chain,
            on_route,
            track,
        } = scratch;
        // The signals do not depend on the blocks, and they refuse many choices: look at them first.
        track.routes.clear();
        on_route.clear();
        chain.clear();
        chain.resize(self.places.len(), false);
        for route in &self.routes {
            let first = on_route.len();
            let mut distance = 0i32;
            for step in self.steps_of(route) {
                if let Some(place) = self.guard(step.guards, chosen) {
                    on_route.push((distance, place));
                }
                distance = distance.wrapping_add(step.length);
            }
            if let Some(place) = self.guard(route.exit_guards, chosen) {
                on_route.push((distance, place));
            }
            let (&(end, _), inner) = on_route[first..].split_last()?;
            for &(_, place) in inner {
                chain[place as usize] = true;
            }
            let approach = on_route[first].0;
            track.routes.push(Route {
                entry: route.entry,
                weight: 0,
                length: end - approach,
                approach,
                tail: distance.wrapping_sub(end),
                visits: (0, 0),
                signals: (first as u32, on_route.len() as u32),
            });
        }
        for route in &track.routes {
            let (_, last) = on_route[route.signals.1 as usize - 1];
            if chain[last as usize] {
                return None;
            }
        }

        parent.clear();
        parent.extend(0..self.parts as u32);
        for &(a, b, cutters) in &self.joints {
            if self.guard(cutters, chosen).is_none() {
                join(parent, a, b);
            }
        }
        let inner = number_sets(parent, blocks);
        // Who uses a block: the junction, the trains of one entry before their first signal or those of one exit
        // behind their last one. Nobody shares a block with another user.
        owner.clear();
        owner.resize(inner as usize, 0);
        track.visits.clear();
        for (source, route) in self.routes.iter().zip(&mut track.routes) {
            let first_visit = track.visits.len();
            let mut distance = -route.approach;
            for step in self.steps_of(source) {
                let block = blocks[step.part as usize];
                let end = distance.wrapping_add(step.length);
                let user = if end <= 0 {
                    2 + source.entry
                } else if distance >= route.length {
                    2 + self.entries as u32 + source.exit
                } else {
                    1
                };
                let known = &mut owner[block as usize];
                if *known != 0 && *known != user {
                    return None;
                }
                *known = user;
                if user == 1 {
                    match track.visits[first_visit..].last_mut() {
                        Some(last) if last.block == block => last.leave = end,
                        _ => track.visits.push(Visit {
                            block,
                            enter: distance,
                            leave: end,
                        }),
                    }
                }
                distance = end;
            }
            track.visits.push(Visit {
                block: inner + source.exit,
                enter: route.length,
                leave: distance.wrapping_add(self.exit_block_units),
            });
            route.visits = (first_visit as u32, track.visits.len() as u32);
        }
        track.signals.clear();
        for route in &track.routes {
            let signals = &on_route[route.signals.0 as usize..route.signals.1 as usize];
            track
                .signals
                .extend(signals.iter().map(|&(at, place)| Signal {
                    at: at - route.approach,
                    chain: chain[place as usize],
                }));
        }
        track.blocks = inner as usize + self.exits;
        track.entries = self.entries;
        track.train_units = self.train_units;
        Some(inner)
    }
}

/// `railLayoutProblem` of `signalLayout.ts`: the problem words, or nothing when a choice leaves a route without
/// protection. `chosen` has one byte per place.
pub fn layout_problem(
    layout_words: &[i32],
    chosen: &[u8],
    set: i32,
) -> Result<Option<Vec<i32>>, String> {
    let layout = Layout::read(layout_words)?;
    if chosen.len() != layout.places.len() {
        return Err(format!(
            "{} places, but the choice has {}",
            layout.places.len(),
            chosen.len()
        ));
    }
    let set = index(set)?;
    let mut scratch = Scratch::default();
    let Some(blocks) = layout.build(chosen, &mut scratch) else {
        return Ok(None);
    };
    let track = &scratch.track;
    let mut words = vec![
        PROBLEM_MAGIC,
        PROBLEM_VERSION,
        blocks as i32,
        layout.entries as i32,
        layout.exits as i32,
        track.routes.len() as i32,
        layout.train_units,
        layout.exit_block_units,
    ];
    words.resize(PROBLEM_HEADER + track.routes.len(), 0);
    for (number, (route, source)) in track.routes.iter().zip(&layout.routes).enumerate() {
        words[PROBLEM_HEADER + number] = words.len() as i32;
        // The last visit is the track behind the exit, which the words do not carry.
        let visits = &track.visits_of(route)[..(route.visits.1 - route.visits.0) as usize - 1];
        let signals = track.signals_of(route);
        words.extend([
            route.entry as i32,
            source.exit as i32,
            layout.weight(number, set),
            route.length,
            visits.len() as i32,
            signals.len() as i32,
            route.approach,
            route.tail,
        ]);
        for visit in visits {
            words.extend([visit.block as i32, visit.enter, visit.leave]);
        }
        words.extend(
            signals
                .iter()
                .flat_map(|signal| [signal.at, i32::from(signal.chain)]),
        );
    }
    Ok(Some(words))
}
