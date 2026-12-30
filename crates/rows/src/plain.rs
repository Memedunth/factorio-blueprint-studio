//! Logarithm and exponent from plain additions, multiplications and divisions, and the seeded generator.
//!
//! `Math.log`, `Math.exp` and `**` may differ in the last bit between JavaScript engines and the C libraries Rust
//! calls, and one bit is enough to accept another move and end in another layout. `packages/engine/src/rows/plainMath.ts`
//! runs the same operations in the same order, so the same seed gives the same search everywhere.

const LN2: f64 = std::f64::consts::LN_2;
const SQRT_HALF: f64 = std::f64::consts::FRAC_1_SQRT_2;

/// Natural logarithm of a finite `x >= 0`; zero gives minus infinity.
pub fn ln(x: f64) -> f64 {
    if x <= 0.0 {
        return f64::NEG_INFINITY;
    }
    // x = m * 2^e with m in [sqrt(1/2), sqrt(2)): halving and doubling are exact.
    let mut m = x;
    let mut e = 0.0;
    while m < SQRT_HALF {
        m *= 2.0;
        e -= 1.0;
    }
    while m >= 2.0 * SQRT_HALF {
        m *= 0.5;
        e += 1.0;
    }
    // ln m = 2 (s + s^3/3 + s^5/5 + ...), |s| < 0.172.
    let s = (m - 1.0) / (m + 1.0);
    let z = s * s;
    let mut sum = 0.0;
    let mut k = 23.0;
    while k > 0.0 {
        sum = sum * z + 1.0 / k;
        k -= 2.0;
    }
    e * LN2 + 2.0 * s * sum
}

/// Exponent of a finite `x <= 700`; far below zero it is zero.
pub fn exp(x: f64) -> f64 {
    if x < -700.0 {
        return 0.0;
    }
    let e = (x / LN2 + 0.5).floor();
    let r = x - e * LN2;
    // Taylor by Horner, |r| <= ln(2) / 2.
    let mut sum = 1.0;
    let mut k = 16.0;
    while k > 0.0 {
        sum = 1.0 + sum * r / k;
        k -= 1.0;
    }
    let mut left = e;
    while left > 0.0 {
        sum *= 2.0;
        left -= 1.0;
    }
    while left < 0.0 {
        sum *= 0.5;
        left += 1.0;
    }
    sum
}

/// `base` to the power `1 / steps`: the cooling factor of one step.
pub fn root(base: f64, steps: f64) -> f64 {
    exp(ln(base) / steps)
}

/// `seededRandom` of `packages/engine/src/rows/search/place.ts`.
#[derive(Clone, Debug)]
pub struct Random {
    state: u32,
}

impl Random {
    pub fn new(seed: u32) -> Self {
        Random { state: seed }
    }

    /// Next number in `[0, 1)`.
    #[inline]
    pub fn draw(&mut self) -> f64 {
        self.state = self.state.wrapping_add(0x6d2b_79f5);
        let state = self.state;
        let mut value = (state ^ (state >> 15)).wrapping_mul(1 | state);
        value = value.wrapping_add((value ^ (value >> 7)).wrapping_mul(61 | value)) ^ value;
        f64::from(value ^ (value >> 14)) / 4_294_967_296.0
    }

    /// `Math.floor(random() * size)`.
    #[inline]
    pub fn pick(&mut self, size: usize) -> usize {
        (self.draw() * size as f64) as usize
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logarithm_and_exponent_are_close_to_the_library_ones() {
        assert_eq!(ln(0.0), f64::NEG_INFINITY);
        assert_eq!(ln(1.0), 0.0);
        assert_eq!(exp(0.0), 1.0);
        assert_eq!(exp(-1e9), 0.0);
        let mut random = Random::new(5);
        for _ in 0..10_000 {
            let x = random.draw();
            assert!((ln(x) - x.ln()).abs() <= 1e-15 * (1.0 + x.ln().abs()));
            let y = -40.0 * x;
            assert!((exp(y) - y.exp()).abs() <= 1e-14 * y.exp());
        }
    }

    /// Bits written by `tests/invariants/row-search-kernel.test.ts` from the TypeScript side.
    #[test]
    fn bits_are_those_of_the_typescript_functions() {
        let mut random = Random::new(1);
        let mut hash = 0u64;
        for _ in 0..1_000 {
            let x = random.draw();
            for value in [ln(x), exp(-20.0 * x), root(0.004, 1.0 + 1e4 * x)] {
                hash = (hash ^ value.to_bits()).wrapping_mul(0x0100_0000_01b3);
            }
        }
        assert_eq!(hash, TYPESCRIPT_BITS, "got {hash:#x}");
    }

    const TYPESCRIPT_BITS: u64 = 0xa3d7_83ae_2c9f_c4d9;
}
