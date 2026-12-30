//! Reader and replayer of differential validator recordings (`tools/validator-parity/cases/*.bin.gz`).

use crate::belt_routing::validate_belt_routing;
use crate::format::{
    compare_belt_routing, compare_lane_flow, compare_steady_state, compare_throughput,
    compare_warmup, BlueprintInput, ComparisonStats, ValidatorOutput, MAGIC, VERSION,
};
use crate::lane_flow::validate_lane_flow;
use crate::steady_state::validate_steady_state;
use crate::throughput::validate_throughput;
use crate::warmup::{validate_warmup, DEFAULT_LIMIT_SEC};

#[derive(Clone, Debug)]
pub struct RecordedCase {
    pub name: String,
    pub in_ints: Vec<i32>,
    pub in_floats: Vec<f64>,
    pub lane_flow: ValidatorOutput,
    pub steady_state: ValidatorOutput,
    pub belt_routing: ValidatorOutput,
    /// `WarmupTimeRule` with its default limit and, to compare every finding, with limit 0.
    pub warmup: ValidatorOutput,
    pub warmup_all: ValidatorOutput,
    pub throughput: ValidatorOutput,
}

#[derive(Clone, Debug)]
pub struct Mismatch {
    pub index: usize,
    pub name: String,
    pub rule: &'static str,
    pub reason: String,
}

#[derive(Clone, Debug, Default)]
pub struct ReplaySummary {
    pub cases: usize,
    pub lane_flow_issues: usize,
    pub steady_state_issues: usize,
    pub belt_routing_issues: usize,
    pub warmup_issues: usize,
    pub warmup_findings: usize,
    pub throughput_issues: usize,
    pub stats: ComparisonStats,
    pub mismatches: Vec<Mismatch>,
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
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

    fn bytes_slice(&mut self, len: usize) -> Result<&'a [u8], String> {
        let slice = self
            .bytes
            .get(self.at..self.at + len)
            .ok_or_else(|| format!("recording truncated at byte {}", self.at))?;
        self.at += len;
        Ok(slice)
    }

    fn many_i32(&mut self, count: u32) -> Result<Vec<i32>, String> {
        let mut out = Vec::with_capacity(count as usize);
        for _ in 0..count {
            out.push(self.i32()?);
        }
        Ok(out)
    }

    fn many_f64(&mut self, count: u32) -> Result<Vec<f64>, String> {
        let mut out = Vec::with_capacity(count as usize);
        for _ in 0..count {
            out.push(self.f64()?);
        }
        Ok(out)
    }

    fn output(&mut self) -> Result<ValidatorOutput, String> {
        let n = self.u32()?;
        let ints = self.many_i32(n)?;
        let n = self.u32()?;
        let floats = self.many_f64(n)?;
        Ok(ValidatorOutput { ints, floats })
    }
}

pub fn parse(bytes: &[u8]) -> Result<Vec<RecordedCase>, String> {
    let mut reader = Reader { bytes, at: 0 };
    if reader.u32()? != MAGIC {
        return Err("not a validator parity recording".into());
    }
    let version = reader.u32()?;
    if version != VERSION {
        return Err(format!("unsupported recording version {version}"));
    }
    let mut cases = Vec::new();
    while reader.at < bytes.len() {
        let tag = reader.u32()?;
        if tag != 1 {
            return Err(format!(
                "unknown record tag {tag} at byte {}",
                reader.at - 4
            ));
        }
        let name_len = reader.u32()? as usize;
        let name = std::str::from_utf8(reader.bytes_slice(name_len)?)
            .map_err(|e| format!("invalid utf8 case name: {e}"))?
            .to_string();
        let n_in_ints = reader.u32()?;
        let in_ints = reader.many_i32(n_in_ints)?;
        let n_in_floats = reader.u32()?;
        let in_floats = reader.many_f64(n_in_floats)?;
        cases.push(RecordedCase {
            name,
            in_ints,
            in_floats,
            lane_flow: reader.output()?,
            steady_state: reader.output()?,
            belt_routing: reader.output()?,
            warmup: reader.output()?,
            warmup_all: reader.output()?,
            throughput: reader.output()?,
        });
    }
    Ok(cases)
}

pub fn replay(cases: &[RecordedCase]) -> Result<ReplaySummary, String> {
    let mut summary = ReplaySummary::default();
    for (index, case) in cases.iter().enumerate() {
        summary.cases += 1;
        summary.lane_flow_issues += *case.lane_flow.ints.first().unwrap_or(&0) as usize;
        summary.steady_state_issues += *case.steady_state.ints.first().unwrap_or(&0) as usize;
        let bp = BlueprintInput::parse(&case.in_ints, &case.in_floats)?;

        let lf_actual = validate_lane_flow(&bp);
        match compare_lane_flow(&case.lane_flow, &lf_actual) {
            Ok(st) => summary.stats.merge(st),
            Err(reason) => summary.mismatches.push(Mismatch {
                index,
                name: case.name.clone(),
                rule: "lane_flow",
                reason,
            }),
        }

        let ss_actual = validate_steady_state(&bp);
        match compare_steady_state(&case.steady_state, &ss_actual) {
            Ok(st) => summary.stats.merge(st),
            Err(reason) => summary.mismatches.push(Mismatch {
                index,
                name: case.name.clone(),
                rule: "steady_state",
                reason,
            }),
        }

        summary.belt_routing_issues += *case.belt_routing.ints.first().unwrap_or(&0) as usize;
        summary.warmup_issues += *case.warmup.ints.first().unwrap_or(&0) as usize;
        summary.warmup_findings += *case.warmup_all.ints.first().unwrap_or(&0) as usize;
        summary.throughput_issues += *case.throughput.ints.first().unwrap_or(&0) as usize;
        type Compare = fn(&ValidatorOutput, &ValidatorOutput) -> Result<ComparisonStats, String>;
        let checks: [(&'static str, &ValidatorOutput, ValidatorOutput, Compare); 4] = [
            (
                "belt_routing",
                &case.belt_routing,
                validate_belt_routing(&bp),
                compare_belt_routing,
            ),
            (
                "warmup",
                &case.warmup,
                validate_warmup(&bp, DEFAULT_LIMIT_SEC),
                compare_warmup,
            ),
            (
                "warmup_all",
                &case.warmup_all,
                validate_warmup(&bp, 0.0),
                compare_warmup,
            ),
            (
                "throughput",
                &case.throughput,
                validate_throughput(&bp),
                compare_throughput,
            ),
        ];
        for (rule, expected, actual, compare) in checks {
            let compared = compare(expected, &actual);
            match compared {
                Ok(st) => summary.stats.merge(st),
                Err(reason) => summary.mismatches.push(Mismatch {
                    index,
                    name: case.name.clone(),
                    rule,
                    reason,
                }),
            }
        }
    }
    Ok(summary)
}
