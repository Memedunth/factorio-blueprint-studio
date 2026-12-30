/**
 * Logarithm and exponent from additions, multiplications and divisions only. `Math.log`, `Math.exp` and `**` may differ
 * in the last bit between JavaScript engines and Rust, and one bit is enough for annealing to accept another move and end
 * with another layout. `crates/rows/src/plain.rs` does the same operations in the same order, so the same seed gives the
 * same search.
 */

/** Natural logarithm of a finite `x ≥ 0`; minus infinity for zero. */
export function plainLog(x: number): number {
  if (x <= 0) return -Infinity;
  // x = m · 2^e, m in [√½, √2): multiplication and division by two are exact.
  let m = x;
  let e = 0;
  while (m < Math.SQRT1_2) {
    m *= 2;
    e -= 1;
  }
  while (m >= 2 * Math.SQRT1_2) {
    m *= 0.5;
    e += 1;
  }
  // ln m = 2 (s + s³/3 + s⁵/5 + …), |s| < 0,172.
  const s = (m - 1) / (m + 1);
  const z = s * s;
  let sum = 0;
  for (let k = 23; k > 0; k -= 2) sum = sum * z + 1 / k;
  return e * Math.LN2 + 2 * s * sum;
}

/** Exponent of a finite `x ≤ 700`; zero far below zero. */
export function plainExp(x: number): number {
  if (x < -700) return 0;
  const e = Math.floor(x / Math.LN2 + 0.5);
  const r = x - e * Math.LN2;
  let sum = 1;
  for (let k = 16; k > 0; k--) sum = 1 + sum * r / k;
  for (let left = e; left > 0; left--) sum *= 2;
  for (let left = e; left < 0; left++) sum *= 0.5;
  return sum;
}

/** Integer power by multiplications: `**` may also differ in the last bit. */
export function plainPower(base: number, exponent: number): number {
  let power = 1;
  for (let left = exponent; left > 0; left--) power *= base;
  return power;
}

/** `base` to the power `1 / steps`: the cooling factor per step. */
export function plainRoot(base: number, steps: number): number {
  return plainExp(plainLog(base) / steps);
}
