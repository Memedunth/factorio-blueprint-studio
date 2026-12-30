//! Saturated traffic through a signalled track: port of `simulateFlow` of `trafficKernel.ts`, and the reader of the
//! problem words (contract: `trafficProblem.ts`).
//!
//! A train always reserves the same blocks between the same two stops, so every stretch is cut out of the visits
//! once. Its times depend only on the place where the train last started from rest, so they are computed once per
//! pair (stretch, start) and then read from a table. The order of the events is that of the TypeScript heap.

pub const PROBLEM_MAGIC: i32 = 0x5241_4c31;
pub const PROBLEM_VERSION: i32 = 2;
pub const PROBLEM_HEADER: usize = 8;
pub const ROUTE_HEADER: usize = 8;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Visit {
    pub block: u32,
    pub enter: i32,
    pub leave: i32,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Signal {
    pub at: i32,
    pub chain: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Route {
    pub entry: u32,
    pub weight: i32,
    /// Distance of the last signal; distances count from the first one.
    pub length: i32,
    /// Track before the first and behind the last signal.
    pub approach: i32,
    pub tail: i32,
    pub visits: (u32, u32),
    pub signals: (u32, u32),
}

/// Routes of a problem. The last visit of every route is the track behind its exit signal.
#[derive(Default)]
pub(crate) struct Track {
    /// Blocks of the area and one block behind every exit.
    pub blocks: usize,
    pub entries: usize,
    pub train_units: i32,
    pub routes: Vec<Route>,
    pub visits: Vec<Visit>,
    pub signals: Vec<Signal>,
}

impl Track {
    pub fn visits_of(&self, route: &Route) -> &[Visit] {
        &self.visits[route.visits.0 as usize..route.visits.1 as usize]
    }

    pub fn signals_of(&self, route: &Route) -> &[Signal] {
        &self.signals[route.signals.0 as usize..route.signals.1 as usize]
    }
}

/// A list length, an index or an offset.
pub(crate) fn index(word: i32) -> Result<usize, String> {
    usize::try_from(word).map_err(|_| format!("negative length or index {word}"))
}

pub(crate) fn read_problem(words: &[i32]) -> Result<Track, String> {
    if words.len() < PROBLEM_HEADER || words[0] != PROBLEM_MAGIC || words[1] != PROBLEM_VERSION {
        return Err("Not a rail traffic problem".into());
    }
    let short = || "the rail traffic problem ends too early".to_string();
    let inner = index(words[2])?;
    let entries = index(words[3])?;
    let exits = index(words[4])?;
    let count = index(words[5])?;
    let exit_units = words[7];
    let mut track = Track {
        blocks: inner + exits,
        entries,
        train_units: words[6],
        ..Track::default()
    };
    let offsets = words
        .get(PROBLEM_HEADER..PROBLEM_HEADER + count)
        .ok_or_else(short)?;
    for &offset in offsets {
        let body = words.get(index(offset)?..).ok_or_else(short)?;
        if body.len() < ROUTE_HEADER {
            return Err(short());
        }
        let (entry, exit) = (index(body[0])?, index(body[1])?);
        let visits_end = ROUTE_HEADER + 3 * index(body[4])?;
        let visits = body.get(ROUTE_HEADER..visits_end).ok_or_else(short)?;
        let signals = body
            .get(visits_end..visits_end + 2 * index(body[5])?)
            .ok_or_else(short)?;
        if entry >= entries || exit >= exits {
            return Err(format!("unknown entry {entry} or exit {exit}"));
        }
        let (length, approach, tail) = (body[3], body[6], body[7]);
        let first_visit = track.visits.len() as u32;
        let first_signal = track.signals.len() as u32;
        for visit in visits.as_chunks::<3>().0 {
            let block = index(visit[0])?;
            if block >= track.blocks {
                return Err(format!("unknown block {block}"));
            }
            track.visits.push(Visit {
                block: block as u32,
                enter: visit[1],
                leave: visit[2],
            });
        }
        track.visits.push(Visit {
            block: (inner + exit) as u32,
            enter: length,
            leave: length.wrapping_add(tail).wrapping_add(exit_units),
        });
        track
            .signals
            .extend(signals.as_chunks::<2>().0.iter().map(|signal| Signal {
                at: signal[0],
                chain: signal[1] != 0,
            }));
        track.routes.push(Route {
            entry: entry as u32,
            weight: body[2],
            length,
            approach,
            tail,
            visits: (first_visit, track.visits.len() as u32),
            signals: (first_signal, track.signals.len() as u32),
        });
    }
    Ok(track)
}

/// Where a train that passes signal `k` may have to stop next: the signal after the first rail signal from `k` on,
/// or the number of signals when the train leaves the area.
pub(crate) fn next_stop(signals: &[Signal], k: usize) -> usize {
    signals[k..]
        .iter()
        .position(|signal| !signal.chain)
        .map_or(signals.len(), |found| k + found + 1)
}

/// Parameters of `simulateFlow`: distance after every tick of acceleration from rest, and its inverse.
pub(crate) struct Motion {
    seed: i32,
    warmup: i64,
    end: i64,
    queue_units: i64,
    top_speed: i64,
    table: Vec<i64>,
    last: i64,
    /// First tick with at least `bucket << shift` units, for a quick start of the search in the table.
    buckets: Vec<u32>,
    shift: u32,
}

impl Motion {
    pub fn new(params: &[i32]) -> Result<Motion, String> {
        let &[seed, warmup, measured, queue, top, length, ref rest @ ..] = params else {
            return Err("flow parameters end too early".into());
        };
        let table: Vec<i64> = rest
            .get(..index(length)?)
            .ok_or("the distance table ends too early")?
            .iter()
            .map(|&units| i64::from(units))
            .collect();
        let Some(&last) = table.last() else {
            return Err("the distance table is empty".into());
        };
        if top <= 0 || table[0] < 0 || table.windows(2).any(|pair| pair[1] < pair[0]) {
            return Err("a train must not slow down while it accelerates".into());
        }
        let wanted = 2 * table.len() as i64;
        let shift = (0..).find(|&shift| last >> shift <= wanted).unwrap();
        let mut buckets = Vec::with_capacity((last >> shift) as usize + 1);
        let mut tick = 0;
        for bucket in 0..=last >> shift {
            while table[tick] < bucket << shift {
                tick += 1;
            }
            buckets.push(tick as u32);
        }
        Ok(Motion {
            seed,
            warmup: i64::from(warmup),
            end: i64::from(warmup) + i64::from(measured),
            queue_units: i64::from(queue),
            top_speed: i64::from(top),
            table,
            last,
            buckets,
            shift,
        })
    }

    fn distance_after(&self, ticks: i64) -> i64 {
        match self.table.get(ticks as usize) {
            Some(&units) => units,
            None => self.last + (((ticks - self.table.len() as i64 + 1) * self.top_speed) >> 10),
        }
    }

    /// Ticks in which a train that has accelerated for `pace` ticks covers `units` more.
    fn ticks_for(&self, pace: i64, units: i64) -> i64 {
        if units <= 0 {
            return 0;
        }
        let goal = self.distance_after(pace) + units;
        let reached = if goal > self.last {
            let full = ((goal - self.last) << 10) + self.top_speed - 1;
            self.table.len() as i64 - 1 + full / self.top_speed
        } else {
            let mut tick = self.buckets[(goal >> self.shift) as usize] as usize;
            while self.table[tick] < goal {
                tick += 1;
            }
            tick as i64
        };
        reached - pace
    }
}

/// Binary heap of events ordered by time, then by number: both are packed into one key.
#[derive(Default)]
struct Events {
    heap: Vec<(u64, u32)>,
    sequence: u32,
    /// Events at or after this time are never taken: only the fact that they exist matters.
    end: i64,
    beyond: bool,
}

impl Events {
    fn clear(&mut self, end: i64) {
        self.heap.clear();
        self.sequence = 0;
        self.end = end;
        self.beyond = false;
    }

    #[inline]
    fn schedule(&mut self, time: i64, event: u32) {
        if time >= self.end {
            self.beyond = true;
            return;
        }
        let item = ((time as u64) << 32 | u64::from(self.sequence), event);
        self.sequence = self.sequence.wrapping_add(1);
        let mut at = self.heap.len();
        self.heap.push(item);
        while at > 0 {
            let up = (at - 1) / 2;
            if self.heap[up].0 <= item.0 {
                break;
            }
            self.heap[at] = self.heap[up];
            at = up;
        }
        self.heap[at] = item;
    }

    #[inline]
    fn time(&self) -> Option<i64> {
        self.heap.first().map(|first| (first.0 >> 32) as i64)
    }

    #[inline]
    fn take(&mut self) -> Option<u32> {
        let last = self.heap.pop()?;
        let heap = self.heap.as_mut_slice();
        let Some(&top) = heap.first() else {
            return Some(last.1);
        };
        let mut at = 0;
        loop {
            let mut child = 2 * at + 1;
            if child + 1 < heap.len() && heap[child + 1].0 < heap[child].0 {
                child += 1;
            }
            if child >= heap.len() || heap[child].0 >= last.0 {
                break;
            }
            heap[at] = heap[child];
            at = child;
        }
        heap[at] = last;
        Some(top.1)
    }
}

/// Event: kind in the two low bits, subject above them.
const RELEASE: u32 = 0;
const ARRIVE: u32 = 1;
const SPAWN: u32 = 2;

const FREE: u32 = u32::MAX;
const UNKNOWN: u32 = u32::MAX;

/// Way from one stop to the next. Stretches of a route follow each other.
#[derive(Clone, Copy)]
struct Stretch {
    route: u32,
    /// Position of the stop among the stops of the route.
    number: u32,
    at: i32,
    until: i32,
    /// Visits to reserve, and visits that the train leaves before the next stop.
    reserve: (u32, u32),
    leave: (u32, u32),
    /// First of the `number + 2` runs: from the queue, then from rest at stop 0, 1… `number`.
    runs: u32,
    /// The train leaves the area after this stretch.
    last: bool,
}

/// A stretch driven after a given start. `ticks`: spawn of the follower (first stretch only), releases, then the
/// arrival at the next stop or the moment when the train is gone.
#[derive(Clone, Copy)]
struct Run {
    ticks: u32,
    pace: i64,
}

struct Train {
    stretch: u32,
    run: u32,
    since: i64,
    entry_wait: i64,
}

/// Simulator with reusable buffers: `prepare` takes a track, `run` drives the trains for one set of weights.
#[derive(Default)]
pub(crate) struct Simulator {
    stretches: Vec<Stretch>,
    first_stretch: Vec<u32>,
    runs: Vec<Run>,
    ticks: Vec<u32>,
    /// Routes of every entry with a positive weight, in order.
    shares: Vec<Vec<(u32, i64)>>,
    totals: Vec<i64>,
    events: Events,
    trains: Vec<Train>,
    waiting: Vec<(u32, u32)>,
    holder: Vec<u32>,
    holds: Vec<u32>,
    pub departures: Vec<i32>,
    pub waits: Vec<i32>,
}

impl Simulator {
    pub fn prepare(&mut self, track: &Track, motion: &Motion) -> Result<(), String> {
        self.stretches.clear();
        self.first_stretch.clear();
        self.runs.clear();
        self.ticks.clear();
        for (number, route) in track.routes.iter().enumerate() {
            self.first_stretch.push(self.stretches.len() as u32);
            let visits = track.visits_of(route);
            let signals = track.signals_of(route);
            if signals.is_empty() {
                return Err(format!("route {number} has no signals"));
            }
            let (mut signal, mut head, mut tail) = (0, 0, 0);
            for stop_number in 0.. {
                let stop = next_stop(signals, signal);
                let last = stop >= signals.len();
                let until = if last {
                    visits[visits.len() - 1].leave
                } else {
                    signals[stop].at
                };
                let mut reserved = head;
                while reserved < visits.len() && visits[reserved].enter < until {
                    reserved += 1;
                }
                let mut left = tail;
                while left < reserved
                    && (last
                        || i64::from(visits[left].leave) + i64::from(track.train_units)
                            <= i64::from(until))
                {
                    left += 1;
                }
                let first = route.visits.0;
                self.stretches.push(Stretch {
                    route: number as u32,
                    number: stop_number,
                    at: signals[signal].at,
                    until,
                    reserve: (first + head as u32, first + reserved as u32),
                    leave: (first + tail as u32, first + left as u32),
                    runs: self.runs.len() as u32,
                    last,
                });
                self.runs.extend((0..stop_number + 2).map(|start| Run {
                    ticks: UNKNOWN,
                    // Only a run from the queue reaches the first stop with a speed.
                    pace: if stop_number == 0 && start == 0 {
                        motion.ticks_for(0, motion.queue_units + i64::from(route.approach))
                    } else {
                        0
                    },
                }));
                if last {
                    break;
                }
                (signal, head, tail) = (stop, reserved, left);
            }
        }
        Ok(())
    }

    /// Times of a run. The stretch before it has been driven by then, so its pace is known.
    fn drive(&mut self, track: &Track, motion: &Motion, stretch: Stretch, run: u32) -> u32 {
        let first = self.ticks.len() as u32;
        let pace = self.runs[run as usize].pace;
        let at = i64::from(stretch.at);
        let train_units = i64::from(track.train_units);
        // A longer time than `u32` holds is behind the end of every simulation.
        let short = |ticks: i64| u32::try_from(ticks).unwrap_or(u32::MAX);
        if stretch.number == 0 {
            self.ticks.push(short(motion.ticks_for(pace, train_units)));
        }
        for visit in &track.visits[stretch.leave.0 as usize..stretch.leave.1 as usize] {
            let cleared = i64::from(visit.leave) + train_units;
            self.ticks.push(short(motion.ticks_for(pace, cleared - at)));
        }
        if stretch.last {
            let route = &track.routes[stretch.route as usize];
            let end = i64::from(route.length) + i64::from(route.tail);
            self.ticks
                .push(short(motion.ticks_for(pace, end + train_units - at)));
        } else {
            let ticks = motion.ticks_for(pace, i64::from(stretch.until) - at);
            self.ticks.push(short(ticks));
            // The same start, one stop further: this stretch has `number + 2` runs.
            self.runs[(run + stretch.number + 2) as usize].pace = pace + ticks;
        }
        self.runs[run as usize].ticks = first;
        first
    }

    /// Lets a train go on from its stop, or returns the first block that another train holds.
    #[inline]
    fn go(&mut self, track: &Track, motion: &Motion, id: u32, time: i64) -> Result<(), u32> {
        let train = &self.trains[id as usize];
        let run = train.run;
        let number = train.stretch;
        let stretch = self.stretches[number as usize];
        let reserve = &track.visits[stretch.reserve.0 as usize..stretch.reserve.1 as usize];
        for visit in reserve {
            let holder = self.holder[visit.block as usize];
            if holder != FREE && holder != id {
                return Err(visit.block);
            }
        }
        for visit in reserve {
            self.holder[visit.block as usize] = id;
            self.holds[visit.block as usize] += 1;
        }
        let mut ticks = self.runs[run as usize].ticks;
        if ticks == UNKNOWN {
            ticks = self.drive(track, motion, stretch, run);
        }
        let mut ticks = self.ticks[ticks as usize..]
            .iter()
            .map(|&delta| time + i64::from(delta));
        let mut next = || ticks.next().unwrap();
        let train = &mut self.trains[id as usize];
        if stretch.number == 0 {
            train.entry_wait = time - train.since;
            // The follower starts from rest as soon as this train has left the queue track.
            let entry = track.routes[stretch.route as usize].entry;
            self.events.schedule(next(), entry << 2 | SPAWN);
        }
        for visit in &track.visits[stretch.leave.0 as usize..stretch.leave.1 as usize] {
            self.events.schedule(next(), visit.block << 2 | RELEASE);
        }
        if stretch.last {
            let gone = next();
            if gone >= motion.warmup && gone < motion.end {
                let route = stretch.route as usize;
                self.departures[route] = self.departures[route].wrapping_add(1);
                self.waits[route] = self.waits[route].wrapping_add(train.entry_wait as i32);
            }
        } else {
            train.stretch = number + 1;
            train.run = run + stretch.number + 2;
            self.events.schedule(next(), id << 2 | ARRIVE);
        }
        Ok(())
    }

    /// One simulation. Returns the status (1 — stuck) and the time of the last event.
    pub fn run(
        &mut self,
        track: &Track,
        motion: &Motion,
        weight_of: impl Fn(usize) -> i32,
    ) -> (i32, i32) {
        self.shares.iter_mut().for_each(Vec::clear);
        self.shares.resize_with(track.entries, Vec::new);
        self.totals.clear();
        self.totals.resize(track.entries, 0);
        for (number, route) in track.routes.iter().enumerate() {
            let weight = i64::from(weight_of(number));
            if weight > 0 {
                self.shares[route.entry as usize].push((number as u32, weight));
                self.totals[route.entry as usize] += weight;
            }
        }
        for buffer in [&mut self.departures, &mut self.waits] {
            buffer.clear();
            buffer.resize(track.routes.len(), 0);
        }
        self.holder.clear();
        self.holder.resize(track.blocks, FREE);
        self.holds.clear();
        self.holds.resize(track.blocks, 0);
        self.trains.clear();
        self.waiting.clear();
        self.events.clear(motion.end);
        for entry in 0..track.entries {
            if self.totals[entry] > 0 {
                self.events.schedule(0, (entry as u32) << 2 | SPAWN);
            }
        }
        let mut random = motion.seed;
        let mut time = 0;
        while let Some(now) = self.events.time() {
            time = now;
            let mut released = false;
            while self.events.time() == Some(time) {
                let event = self.events.take().unwrap();
                let subject = event >> 2;
                match event & 3 {
                    RELEASE => {
                        let holds = &mut self.holds[subject as usize];
                        *holds -= 1;
                        if *holds == 0 {
                            self.holder[subject as usize] = FREE;
                        }
                        released = true;
                    }
                    ARRIVE => {
                        self.trains[subject as usize].since = time;
                        if let Err(block) = self.go(track, motion, subject, time) {
                            let train = &mut self.trains[subject as usize];
                            let stretch = &self.stretches[train.stretch as usize];
                            train.run = stretch.runs + stretch.number + 1;
                            self.waiting.push((subject, block));
                        }
                    }
                    _ => {
                        random = random.wrapping_mul(1_103_515_245).wrapping_add(12345);
                        random &= 0x7fff_ffff;
                        let mut left = i64::from(random >> 8) % self.totals[subject as usize];
                        let route = self.shares[subject as usize]
                            .iter()
                            .find(|share| {
                                left -= share.1;
                                left < 0
                            })
                            .expect("the weights add up to the total")
                            .0;
                        let stretch = self.first_stretch[route as usize];
                        let run = self.stretches[stretch as usize].runs;
                        let queue_ticks = self.runs[run as usize].pace;
                        let id = self.trains.len() as u32;
                        self.trains.push(Train {
                            stretch,
                            run,
                            since: 0,
                            entry_wait: 0,
                        });
                        self.events.schedule(time + queue_ticks, id << 2 | ARRIVE);
                    }
                }
            }
            if released {
                let mut kept = 0;
                for at in 0..self.waiting.len() {
                    let (id, block) = self.waiting[at];
                    // Nothing changed for a train whose block is still held by another one.
                    let holder = self.holder[block as usize];
                    let blocked = if holder != FREE && holder != id {
                        Err(block)
                    } else {
                        self.go(track, motion, id, time)
                    };
                    if let Err(block) = blocked {
                        self.waiting[kept] = (id, block);
                        kept += 1;
                    }
                }
                self.waiting.truncate(kept);
            }
        }
        (i32::from(!self.events.beyond), time as i32)
    }
}

/// `simulateFlow` of `trafficKernel.ts`: `[status, last tick, departures x routes, summed waiting ticks x routes]`.
pub fn simulate_flow(problem: &[i32], params: &[i32]) -> Result<Vec<i32>, String> {
    let track = read_problem(problem)?;
    let motion = Motion::new(params)?;
    let mut simulator = Simulator::default();
    simulator.prepare(&track, &motion)?;
    let (status, time) = simulator.run(&track, &motion, |route| track.routes[route].weight);
    let mut answer = Vec::with_capacity(2 + 2 * track.routes.len());
    answer.extend([status, time]);
    answer.extend_from_slice(&simulator.departures);
    answer.extend_from_slice(&simulator.waits);
    Ok(answer)
}
