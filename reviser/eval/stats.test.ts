/** HOW-42: the statistics, against known values. */
import { describe, expect, test } from "bun:test";
import { MIN_DISCORDANT, benjaminiHochberg, enoughDiscordant, mcnemarExact, median } from "./stats";

describe("exact two-sided McNemar", () => {
  test("no discordant pairs: p = 1", () => expect(mcnemarExact(0, 0)).toBe(1));
  test("all discordant one way: (0, 10) = 2 · 0.5^10", () => {
    expect(mcnemarExact(0, 10)).toBeCloseTo(2 * 0.5 ** 10, 12);
    expect(mcnemarExact(10, 0)).toBeCloseTo(2 * 0.5 ** 10, 12);
  });
  test("a balanced split: (5, 5) = 1", () => expect(mcnemarExact(5, 5)).toBe(1));
  test("a textbook value: (2, 8) — P(X ≤ 2 | n=10) = 56/1024, doubled", () => expect(mcnemarExact(2, 8)).toBeCloseTo((2 * 56) / 1024, 12));
  test("large n stays a probability", () => {
    const p = mcnemarExact(400, 600);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1e-9);
  });
  test("power: 5 one-way discordant pairs cannot reach 0.05, 6 can", () => {
    expect(mcnemarExact(0, 5)).toBeGreaterThan(0.05);
    expect(mcnemarExact(0, 6)).toBeLessThan(0.05);
    expect(MIN_DISCORDANT).toBe(6);
    expect(enoughDiscordant(5)).toBe(false);
    expect(enoughDiscordant(6)).toBe(true);
  });
});

describe("Benjamini–Hochberg", () => {
  test("the worked example: p = [0.01, 0.04, 0.03, 0.005] → [0.02, 0.04, 0.04, 0.02]", () => {
    // ranked 0.005, 0.01, 0.03, 0.04 → ×4/1, ×4/2, ×4/3, ×4/4 = 0.02, 0.02, 0.04, 0.04 (monotone)
    const adj = benjaminiHochberg([0.01, 0.04, 0.03, 0.005]);
    [0.02, 0.04, 0.04, 0.02].forEach((v, i) => expect(adj[i]).toBeCloseTo(v, 12));
  });
  test("monotone: a larger raw p never gets a smaller adjusted one, and nothing exceeds 1", () => {
    const adj = benjaminiHochberg([0.04, 0.045, 0.9]);
    expect(adj[0]).toBeCloseTo(0.0675, 12);
    expect(adj[1]).toBeCloseTo(0.0675, 12);
    expect(adj[2]).toBe(0.9);
    expect(benjaminiHochberg([0.6, 0.7])).toEqual([0.7, 0.7]);
  });
  test("one comparison is unchanged", () => expect(benjaminiHochberg([0.03])).toEqual([0.03]));
});

test("median", () => {
  expect(median([])).toBeNull();
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 2, 3])).toBe(2.5);
});

import { bootstrapCI, cohensKappa, MIN_NONZERO, pairedPermutation, wilson } from "./stats";

describe("HOW-100 paired permutation, bootstrap, Wilson, κ", () => {
  test("six equal differences all one way: p = 2/64; five: 2/32 — hence MIN_NONZERO = 6", () => {
    expect(pairedPermutation([1, 1, 1, 1, 1, 1])).toBeCloseTo(2 / 64, 12);
    expect(pairedPermutation([1, 1, 1, 1, 1])).toBeCloseTo(2 / 32, 12);
    expect(MIN_NONZERO).toBe(6);
    expect(pairedPermutation([0, 0])).toBe(1);
    // zeros carry no sign
    expect(pairedPermutation([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0, 0])).toBeCloseTo(2 / 64, 12);
  });

  test("a symmetric set is p = 1 and its CI covers 0", () => {
    expect(pairedPermutation([0.5, -0.5, 1, -1])).toBe(1);
    const ci = bootstrapCI([0.5, -0.5, 1, -1, 0, 0])!;
    expect(ci[0]).toBeLessThan(0);
    expect(ci[1]).toBeGreaterThan(0);
  });

  test("seeded: the same input gives the same CI and the same sampled p", () => {
    const xs = [0.1, 0.4, -0.2, 0.5, 0.3, 0, 0.2];
    expect(bootstrapCI(xs, { seed: 7 })).toEqual(bootstrapCI(xs, { seed: 7 })!);
    const big = Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? -0.5 : 0.5));
    expect(pairedPermutation(big, { seed: 3 })).toBe(pairedPermutation(big, { seed: 3 }));
    expect(bootstrapCI([])).toBeNull();
    expect(bootstrapCI([0.25])).toEqual([0.25, 0.25]);
  });

  test("Wilson against known values", () => {
    const [lo, hi] = wilson(8, 10)!;
    expect(lo).toBeCloseTo(0.4902, 3);
    expect(hi).toBeCloseTo(0.9433, 3);
    expect(wilson(0, 0)).toBeNull();
    expect(wilson(0, 5)![0]).toBe(0);
  });

  test("κ against a hand-computed 2×2", () => {
    // a=yes/b=yes 20, yes/no 5, no/yes 10, no/no 15 → po 0.7, pe 0.5·0.6+0.5·0.4 = 0.5, κ 0.4
    const pairs: Array<[boolean, boolean]> = [
      ...Array.from({ length: 20 }, () => [true, true] as [boolean, boolean]),
      ...Array.from({ length: 5 }, () => [true, false] as [boolean, boolean]),
      ...Array.from({ length: 10 }, () => [false, true] as [boolean, boolean]),
      ...Array.from({ length: 15 }, () => [false, false] as [boolean, boolean]),
    ];
    const k = cohensKappa(pairs);
    expect(k.n).toBe(50);
    expect(k.agreement).toBeCloseTo(0.7, 12);
    expect(k.kappa).toBeCloseTo(0.4, 12);
    expect(cohensKappa([[true, true], [true, true]]).kappa).toBeNull();
  });
});
