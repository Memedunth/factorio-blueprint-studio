//! Flat `Int32Array` layout shared by the WASM bindings and the recordings (`tools/row-composer/src/channelKernel.ts`).
//!
//! Segment: `net, flags (1 fluid, 2 has leak), a, b, leak, reach, joints…, arms…, keep…, stubs…`, where every list is
//! its length followed by its records: joint `x`; arm `machine, side (0 top, 1 bottom), near, far, free`; keep
//! `lo, hi`; stub `x, side, maxDepth, pin (0 or 1)`. Links: `x, from, to` per link. Answer: `[0]` unsolvable,
//! `[1, tracks, track…]` solved, `[2]` node limit.

use crate::channel::{ArmPin, Link, Outcome, Segment, Stub};

struct Words<'a> {
    words: &'a [i32],
    at: usize,
}

impl Words<'_> {
    fn next(&mut self) -> Result<i32, String> {
        let word = *self
            .words
            .get(self.at)
            .ok_or_else(|| format!("segment words end at {}", self.at))?;
        self.at += 1;
        Ok(word)
    }

    fn count(&mut self) -> Result<usize, String> {
        let count = self.next()?;
        usize::try_from(count).map_err(|_| format!("negative list length {count}"))
    }

    fn side(&mut self) -> Result<bool, String> {
        match self.next()? {
            0 => Ok(true),
            1 => Ok(false),
            other => Err(format!("side must be 0 or 1, got {other}")),
        }
    }
}

pub fn segment_from_words(words: &[i32]) -> Result<Segment, String> {
    let mut input = Words { words, at: 0 };
    let net = input.next()?;
    let flags = input.next()?;
    if flags & !3 != 0 {
        return Err(format!("unknown segment flags {flags}"));
    }
    let a = input.next()?;
    let b = input.next()?;
    let leak = input.next()?;
    let reach = input.next()?;
    let joints = (0..input.count()?)
        .map(|_| input.next())
        .collect::<Result<_, _>>()?;
    let arms = (0..input.count()?)
        .map(|_| {
            Ok(ArmPin {
                machine: input.next()?,
                top: input.side()?,
                near: input.next()?,
                far: input.next()?,
                free: input.next()?,
            })
        })
        .collect::<Result<_, String>>()?;
    let keep = (0..input.count()?)
        .map(|_| Ok((input.next()?, input.next()?)))
        .collect::<Result<_, String>>()?;
    let stubs = (0..input.count()?)
        .map(|_| {
            Ok(Stub {
                x: input.next()?,
                top: input.side()?,
                max_depth: input.next()?,
                pin: input.next()? != 0,
            })
        })
        .collect::<Result<_, String>>()?;
    if input.at != words.len() {
        return Err(format!(
            "{} words left after the segment",
            words.len() - input.at
        ));
    }
    Ok(Segment {
        net,
        fluid: flags & 1 != 0,
        a,
        b,
        leak: (flags & 2 != 0).then_some(leak),
        joints,
        arms,
        keep,
        reach,
        stubs,
    })
}

pub fn links_from_words(words: &[i32]) -> Result<Vec<Link>, String> {
    if !words.len().is_multiple_of(3) {
        return Err(format!("{} link words is not a multiple of 3", words.len()));
    }
    Ok(words
        .as_chunks::<3>()
        .0
        .iter()
        .map(|link| Link {
            x: link[0],
            from: link[1],
            to: link[2],
        })
        .collect())
}

pub fn outcome_to_words(outcome: &Outcome) -> Vec<i32> {
    match outcome {
        Outcome::Unsolvable => vec![0],
        Outcome::Solved { tracks, track } => {
            let mut words = Vec::with_capacity(track.len() + 2);
            words.push(1);
            words.push(*tracks);
            words.extend_from_slice(track);
            words
        }
        Outcome::Limit => vec![2],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_words_round_trip_every_field() {
        let words = [
            7, 3, 2, 9, 10, 4, // net, flags, a, b, leak, reach
            2, 2, 9, // joints
            1, 5, 1, 1, 2, 3, // arms
            1, 3, 5, // keep
            1, 4, 0, 2, 1, // stubs
        ];
        let segment = segment_from_words(&words).unwrap();
        assert_eq!(
            segment,
            Segment {
                net: 7,
                fluid: true,
                a: 2,
                b: 9,
                leak: Some(10),
                joints: vec![2, 9],
                arms: vec![ArmPin {
                    machine: 5,
                    top: false,
                    near: 1,
                    far: 2,
                    free: 3
                }],
                keep: vec![(3, 5)],
                reach: 4,
                stubs: vec![Stub {
                    x: 4,
                    top: true,
                    max_depth: 2,
                    pin: true
                }],
            }
        );
        assert!(segment_from_words(&words[..words.len() - 1]).is_err());
        assert!(segment_from_words(&[words.as_slice(), &[0]].concat()).is_err());
        assert!(links_from_words(&[1, 2]).is_err());
        assert_eq!(
            outcome_to_words(&Outcome::Solved {
                tracks: 2,
                track: vec![2, 1]
            }),
            vec![1, 2, 2, 1]
        );
    }
}
