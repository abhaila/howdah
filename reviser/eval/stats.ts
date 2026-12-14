/**
 * The paired-comparison statistics the A/B harness reports (HOW-42), as the harness-design
 * study does it (HOW-32): task-paired binary outcomes, an EXACT two-sided McNemar test, and
 * Benjamini–Hochberg correction when several comparisons are made at once.
 *
 * Exact, not the chi-square approximation, because Howdah's case sets are small: with a handful
 * of discordant pairs the approximation is meaningless. And honest about power — below
 * MIN_DISCORDANT discordant pairs no exact two-sided test can reach p < 0.05 at all, so the
 * verdict there is "not enough cases to tell", never "no difference".
 */

/** log n! by summation — exact enough for n in the thousands, no gamma approximation needed */
function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/** P(X = k) for X ~ Binomial(n, 1/2) */
function binomHalf(k: number, n: number): number {
  return Math.exp(logFactorial(n) - logFactorial(k) - logFactorial(n - k) - n * Math.LN2);
}

/**
 * Exact two-sided McNemar p for `b` (A passed, B failed) and `c` (B passed, A failed):
 * min(1, 2 · P(X ≤ min(b, c))), X ~ Binomial(b + c, 1/2). 1 when there are no discordant pairs.
 */
export function mcnemarExact(b: number, c: number): number {
  if (!Number.isInteger(b) || !Number.isInteger(c) || b < 0 || c < 0) throw new Error(`mcnemarExact needs counts, got ${b}, ${c}`);
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binomHalf(i, n);
  return Math.min(1, 2 * tail);
}

/**
 * Below this many discordant pairs, even a perfectly one-sided split cannot give an exact
 * two-sided p under 0.05 (5 discordant pairs all one way: p = 2 · 0.5^5 = 0.0625).
 */
export const MIN_DISCORDANT = 6;

export function enoughDiscordant(discordant: number): boolean {
  return discordant >= MIN_DISCORDANT;
}

/**
 * Benjamini–Hochberg adjusted p-values (step-up, monotone), in the INPUT order: rank the p's,
 * scale each by m / rank, then take the running minimum from the largest rank down.
 */
export function benjaminiHochberg(ps: readonly number[]): number[] {
  const m = ps.length;
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(m);
  let running = 1;
  for (let r = m; r >= 1; r--) {
    const { p, i } = order[r - 1]!;
    running = Math.min(running, (p * m) / r);
    adjusted[i] = Math.min(1, running);
  }
  return adjusted;
}

export function median(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// ---- HOW-100: repeats compared, intervals reported --------------------------------------
//
// With `--repeat > 1` each case has a PASS RATE per arm rather than one binary outcome, so the
// paired binary test above no longer applies. The comparison becomes a paired test over the
// per-case differences (B's rate − A's rate): an exact sign-flip permutation test for the p, a
// seeded percentile bootstrap for the 95% CI of the mean difference. Both deterministic — a
// report run twice says the same thing. Wilson for a single success rate (the "since accept"
// panel), and Cohen's κ for judge–human agreement (HOW-129's tooling).

/** mulberry32 — a tiny seeded PRNG, so Monte Carlo p's and bootstrap CIs are reproducible */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** above this many non-zero differences the sign-flip test samples instead of enumerating */
export const EXACT_PERMUTATION_MAX = 16;

/**
 * Below this many NON-ZERO per-case differences, even a perfectly one-sided set cannot reach a
 * two-sided sign-flip p under 0.05 (5 all one way: p = 2/32 = 0.0625) — MIN_DISCORDANT's logic.
 */
export const MIN_NONZERO = 6;

/**
 * Two-sided paired permutation (sign-flip) test of mean(diffs) = 0. Zeros carry no sign and are
 * dropped. Exhaustive over every sign pattern up to EXACT_PERMUTATION_MAX non-zero differences;
 * above that, `samples` seeded random patterns with the (k + 1) / (N + 1) estimator.
 */
export function pairedPermutation(diffs: readonly number[], opts: { samples?: number; seed?: number } = {}): number {
  const xs = diffs.filter((d) => d !== 0);
  const n = xs.length;
  if (n === 0) return 1;
  const observed = Math.abs(xs.reduce((s, x) => s + x, 0));
  const eps = 1e-9 * Math.max(1, observed);
  if (n <= EXACT_PERMUTATION_MAX) {
    let hits = 0;
    const total = 1 << n;
    for (let mask = 0; mask < total; mask++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += mask & (1 << i) ? -xs[i]! : xs[i]!;
      if (Math.abs(s) >= observed - eps) hits++;
    }
    return Math.min(1, hits / total);
  }
  const samples = opts.samples ?? 20000;
  const rand = seededRandom(opts.seed ?? 1);
  let hits = 0;
  for (let k = 0; k < samples; k++) {
    let s = 0;
    for (const x of xs) s += rand() < 0.5 ? -x : x;
    if (Math.abs(s) >= observed - eps) hits++;
  }
  return Math.min(1, (hits + 1) / (samples + 1));
}

export function mean(xs: readonly number[]): number | null {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

/** percentile of a SORTED array, linear between ranks */
function percentile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Seeded percentile bootstrap 95% CI of the mean of `xs` (for paired data, pass the per-case
 * differences). null for an empty sample; a single value is its own interval.
 */
export function bootstrapCI(xs: readonly number[], opts: { resamples?: number; seed?: number } = {}): [number, number] | null {
  const n = xs.length;
  if (n === 0) return null;
  if (n === 1) return [xs[0]!, xs[0]!];
  const resamples = opts.resamples ?? 10000;
  const rand = seededRandom(opts.seed ?? 1);
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += xs[Math.floor(rand() * n)]!;
    means[r] = s / n;
  }
  means.sort((a, b) => a - b);
  return [percentile(means, 0.025), percentile(means, 0.975)];
}

/** Wilson score 95% interval for k successes in n trials; null when n is 0 */
export function wilson(k: number, n: number, z = 1.959963984540054): [number, number] | null {
  if (n === 0) return null;
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || k > n) throw new Error(`wilson needs 0 ≤ k ≤ n, got ${k}/${n}`);
  const p = k / n;
  const z2 = z * z;
  const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/**
 * Cohen's κ for two raters' binary labels: (p_o − p_e) / (1 − p_e). `kappa` is null when chance
 * agreement is total (both raters gave one label throughout) — κ is undefined there, and a
 * number would claim agreement nobody measured.
 */
export function cohensKappa(pairs: ReadonlyArray<readonly [boolean, boolean]>): { n: number; agreement: number | null; kappa: number | null } {
  const n = pairs.length;
  if (n === 0) return { n, agreement: null, kappa: null };
  let agree = 0;
  let aYes = 0;
  let bYes = 0;
  for (const [a, b] of pairs) {
    if (a === b) agree++;
    if (a) aYes++;
    if (b) bYes++;
  }
  const po = agree / n;
  const pe = (aYes / n) * (bYes / n) + (1 - aYes / n) * (1 - bYes / n);
  return { n, agreement: po, kappa: pe >= 1 ? null : (po - pe) / (1 - pe) };
}
