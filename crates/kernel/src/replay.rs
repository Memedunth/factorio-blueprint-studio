//! Reader of the differential recordings (`tools/kernel-parity/cases/*.bin.gz`, layout in
//! `tools/kernel-parity/src/format.ts`) and their replay through the kernel.

use crate::route::{Corridor, Kernel};

const MAGIC: u32 = 0x4b53_4246;
const VERSION: u32 = 1;

/// One record of a recording.
#[derive(Clone, Debug)]
pub enum Event {
    Corridor {
        id: u32,
        width: i32,
        height: i32,
        columns: i32,
    },
    Diff {
        id: u32,
        array: u32,
        indices: Vec<u32>,
        values: Vec<i32>,
    },
    Search {
        id: u32,
        ints: Vec<i32>,
        floats: Vec<f64>,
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

    fn many<T>(
        &mut self,
        count: u32,
        read: fn(&mut Self) -> Result<T, String>,
    ) -> Result<Vec<T>, String> {
        (0..count).map(|_| read(self)).collect()
    }
}

/// Parses an uncompressed recording.
pub fn parse(bytes: &[u8]) -> Result<Vec<Event>, String> {
    let mut reader = Reader { bytes, at: 0 };
    if reader.u32()? != MAGIC {
        return Err("not a kernel parity recording".into());
    }
    let version = reader.u32()?;
    if version != VERSION {
        return Err(format!("unsupported recording version {version}"));
    }
    let mut events = Vec::new();
    while reader.at < bytes.len() {
        let tag = reader.u32()?;
        let event = match tag {
            1 => Event::Corridor {
                id: reader.u32()?,
                width: reader.u32()? as i32,
                height: reader.u32()? as i32,
                columns: reader.u32()? as i32,
            },
            2 => {
                let id = reader.u32()?;
                let array = reader.u32()?;
                let count = reader.u32()?;
                let indices = reader.many(count, Reader::u32)?;
                let values = reader.many(count, Reader::i32)?;
                Event::Diff {
                    id,
                    array,
                    indices,
                    values,
                }
            }
            3 => {
                let id = reader.u32()?;
                let ints = reader.u32()?;
                let floats = reader.u32()?;
                let ints = reader.many(ints, Reader::i32)?;
                let floats = reader.many(floats, Reader::f64)?;
                let outputs = reader.u32()?;
                let expected = reader.many(outputs, Reader::i32)?;
                Event::Search {
                    id,
                    ints,
                    floats,
                    expected,
                }
            }
            _ => {
                return Err(format!(
                    "unknown record tag {tag} at byte {}",
                    reader.at - 4
                ))
            }
        };
        events.push(event);
    }
    Ok(events)
}

/// A search whose kernel output differs from the recorded TypeScript output.
#[derive(Debug)]
pub struct Mismatch {
    /// Index of the search in the recording, from 0.
    pub search: usize,
    pub expected: Vec<i32>,
    pub actual: Vec<i32>,
}

/// Totals of one replay.
#[derive(Debug, Default)]
pub struct Replay {
    pub searches: usize,
    pub found: usize,
    pub mismatches: Vec<Mismatch>,
}

/// Replays every record: applies state changes and runs each search, comparing its output with the recording.
pub fn replay(events: &[Event], kernel: &mut Kernel) -> Result<Replay, String> {
    let mut corridors: Vec<Option<Corridor>> = Vec::new();
    let mut result = Replay::default();
    for event in events {
        match event {
            Event::Corridor {
                id,
                width,
                height,
                columns,
            } => {
                let id = *id as usize;
                if corridors.len() <= id {
                    corridors.resize(id + 1, None);
                }
                corridors[id] = Some(Corridor::new(*width, *height, *columns));
            }
            Event::Diff {
                id,
                array,
                indices,
                values,
            } => corridors
                .get_mut(*id as usize)
                .and_then(Option::as_mut)
                .ok_or_else(|| format!("state change for unknown corridor {id}"))?
                .apply(*array, indices, values)?,
            Event::Search {
                id,
                ints,
                floats,
                expected,
            } => {
                let corridor = corridors
                    .get(*id as usize)
                    .and_then(Option::as_ref)
                    .ok_or_else(|| format!("search on unknown corridor {id}"))?;
                let actual = kernel.search_words(corridor, ints, floats)?.to_words();
                if actual.first() == Some(&crate::route::status::FOUND) {
                    result.found += 1;
                }
                if &actual != expected {
                    result.mismatches.push(Mismatch {
                        search: result.searches,
                        expected: expected.clone(),
                        actual,
                    });
                }
                result.searches += 1;
            }
        }
    }
    Ok(result)
}
