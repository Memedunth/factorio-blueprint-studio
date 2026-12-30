//! Railway traffic kernel of Factorio Blueprint Studio (`docs/architecture.md`).
//!
//! Ports of the heavy railway calculations of `packages/engine/src/railway`: the flow model and the deadlock search
//! (`trafficKernel.ts`), the traffic problem of a choice of signals and the signal search (`signalLayout.ts`). Flat
//! `i32` words in, flat `i32` words out, the same contracts. The TypeScript modules stay the reference, and
//! `tests/parity.rs` replays the cases they recorded (`tools/rail-junctions/parity`).

pub mod deadlock;
pub mod flow;
pub mod layout;
pub mod search;

#[cfg(feature = "wasm")]
mod wasm;

/// Recordings of `tools/rail-junctions/src/recordParity.ts` for the differential test and the native benchmark.
///
/// Little-endian `i32` words: magic `FBRR`, version, number of lists, lists (length, words), number of cases, cases
/// (function, argument lists a and b, set, answer list). Cases share equal lists.
pub mod replay {
    const MAGIC: i32 = 0x5252_4246;
    const VERSION: i32 = 1;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Function {
        FindDeadlock,
        SimulateFlow,
        LayoutProblem,
        SearchSignals,
    }

    pub struct Case {
        pub function: Function,
        /// Problem or layout words.
        pub a: usize,
        /// Parameters, or the choice of `LayoutProblem`.
        pub b: usize,
        pub set: i32,
        pub answer: usize,
    }

    pub struct Recording {
        pub lists: Vec<Vec<i32>>,
        pub cases: Vec<Case>,
    }

    pub fn parse(bytes: &[u8]) -> Result<Recording, String> {
        if !bytes.len().is_multiple_of(4) {
            return Err("recording is not a list of words".into());
        }
        let mut words = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|word| i32::from_le_bytes(*word));
        let mut next = || words.next().ok_or("recording ends too early");
        if next()? != MAGIC || next()? != VERSION {
            return Err("not a railway recording of this version".into());
        }
        let mut lists = Vec::new();
        for _ in 0..next()? {
            let length = next()?;
            lists.push((0..length).map(|_| next()).collect::<Result<Vec<_>, _>>()?);
        }
        let mut cases = Vec::new();
        for _ in 0..next()? {
            let function = match next()? {
                0 => Function::FindDeadlock,
                1 => Function::SimulateFlow,
                2 => Function::LayoutProblem,
                3 => Function::SearchSignals,
                other => return Err(format!("unknown function {other}")),
            };
            let [a, b] = [next()? as usize, next()? as usize];
            let set = next()?;
            let answer = next()? as usize;
            if a.max(b).max(answer) >= lists.len() {
                return Err("case refers to a missing list".into());
            }
            cases.push(Case {
                function,
                a,
                b,
                set,
                answer,
            });
        }
        Ok(Recording { lists, cases })
    }

    /// Runs the kernel on the inputs of a case.
    pub fn run(recording: &Recording, case: &Case) -> Result<Vec<i32>, String> {
        let a = &recording.lists[case.a];
        let b = &recording.lists[case.b];
        match case.function {
            Function::FindDeadlock => crate::deadlock::find_deadlock(a, b),
            Function::SimulateFlow => crate::flow::simulate_flow(a, b),
            Function::LayoutProblem => {
                let chosen: Vec<u8> = b.iter().map(|&word| word as u8).collect();
                crate::layout::layout_problem(a, &chosen, case.set)
                    .map(|problem| problem.unwrap_or_default())
            }
            Function::SearchSignals => crate::search::search_signals(a, b),
        }
    }
}
