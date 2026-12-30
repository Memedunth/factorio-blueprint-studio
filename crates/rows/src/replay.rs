//! Reader of the differential recordings (`tools/row-composer/parity/*.bin.gz`, written by `channelKernel.ts`) and
//! their replay through the kernel.
//!
//! Layout, little-endian: magic `FBRC`, version, then events until the end. Event tag 0 opens solver `s`; tag 1 adds
//! a segment to `s` (`s, id, length, words…`); tag 2 is one `solve` call of `s` with its answer (`s, maxTracks,
//! nodeLimit as f64, ids, link words, answer words`, each list with its length first).

use crate::channel::ChannelSolver;
use crate::words::{links_from_words, outcome_to_words, segment_from_words};
use std::collections::HashMap;

const MAGIC: u32 = 0x4352_4246;
const VERSION: u32 = 1;

#[derive(Clone, Debug)]
pub enum Event {
    Open {
        solver: u32,
    },
    Add {
        solver: u32,
        id: u32,
        words: Vec<i32>,
    },
    Solve {
        solver: u32,
        max_tracks: i32,
        node_limit: f64,
        ids: Vec<u32>,
        links: Vec<i32>,
        expected: Vec<i32>,
    },
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N], String> {
        let slice = self
            .bytes
            .get(self.at..self.at + N)
            .ok_or_else(|| format!("recording truncated at byte {}", self.at))?;
        self.at += N;
        Ok(slice.try_into().expect("slice of N bytes"))
    }

    fn u32(&mut self) -> Result<u32, String> {
        self.take().map(u32::from_le_bytes)
    }

    fn i32(&mut self) -> Result<i32, String> {
        self.take().map(i32::from_le_bytes)
    }

    fn f64(&mut self) -> Result<f64, String> {
        self.take().map(f64::from_le_bytes)
    }

    fn many<T>(&mut self, read: impl Fn(&mut Self) -> Result<T, String>) -> Result<Vec<T>, String> {
        let count = self.u32()? as usize;
        (0..count).map(|_| read(self)).collect()
    }
}

pub fn parse(bytes: &[u8]) -> Result<Vec<Event>, String> {
    let mut reader = Reader { bytes, at: 0 };
    if reader.u32()? != MAGIC {
        return Err("not a channel recording (magic)".into());
    }
    let version = reader.u32()?;
    if version != VERSION {
        return Err(format!("recording version {version}, expected {VERSION}"));
    }
    let mut events = Vec::new();
    while reader.at < bytes.len() {
        let event = match reader.u32()? {
            0 => Event::Open {
                solver: reader.u32()?,
            },
            1 => Event::Add {
                solver: reader.u32()?,
                id: reader.u32()?,
                words: reader.many(Reader::i32)?,
            },
            2 => Event::Solve {
                solver: reader.u32()?,
                max_tracks: reader.i32()?,
                node_limit: reader.f64()?,
                ids: reader.many(Reader::u32)?,
                links: reader.many(Reader::i32)?,
                expected: reader.many(Reader::i32)?,
            },
            tag => return Err(format!("unknown event tag {tag} at byte {}", reader.at - 4)),
        };
        events.push(event);
    }
    Ok(events)
}

#[derive(Debug)]
pub struct Mismatch {
    /// Number of the `solve` call in the recording.
    pub call: usize,
    pub expected: Vec<i32>,
    pub actual: Vec<i32>,
}

#[derive(Debug, Default)]
pub struct Replay {
    pub solves: usize,
    pub solved: usize,
    pub unsolvable: usize,
    pub limits: usize,
    pub mismatches: Vec<Mismatch>,
}

/// Replays every event; an answer that differs from the recorded one is a mismatch, a malformed event an error.
pub fn replay(events: &[Event]) -> Result<Replay, String> {
    let mut solvers: HashMap<u32, ChannelSolver> = HashMap::new();
    let mut result = Replay::default();
    for event in events {
        match event {
            Event::Open { solver } => {
                solvers.insert(*solver, ChannelSolver::new());
            }
            Event::Add { solver, id, words } => {
                let kernel = solvers
                    .get_mut(solver)
                    .ok_or_else(|| format!("solver {solver} is not open"))?;
                let added = kernel.add(segment_from_words(words)?);
                if added != *id {
                    return Err(format!("solver {solver} numbered segment {id} as {added}"));
                }
            }
            Event::Solve {
                solver,
                max_tracks,
                node_limit,
                ids,
                links,
                expected,
            } => {
                let kernel = solvers
                    .get_mut(solver)
                    .ok_or_else(|| format!("solver {solver} is not open"))?;
                let outcome =
                    kernel.solve(ids, &links_from_words(links)?, *max_tracks, *node_limit)?;
                let actual = outcome_to_words(&outcome);
                match actual.first() {
                    Some(0) => result.unsolvable += 1,
                    Some(1) => result.solved += 1,
                    _ => result.limits += 1,
                }
                if actual != *expected {
                    result.mismatches.push(Mismatch {
                        call: result.solves,
                        expected: expected.clone(),
                        actual,
                    });
                }
                result.solves += 1;
            }
        }
    }
    Ok(result)
}
