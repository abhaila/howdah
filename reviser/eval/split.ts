/**
 * HOW-100 (Fix step 1): the golden set's held-out split, read by everything that must respect it.
 *
 * `reviser/eval/cases/golden/split.json` lists, by RUN id, which mined runs are held out and which
 * the reviser may learn from (reviser/eval/mine.ts writes it). Held-out runs are what an A/B is
 * judged on, so the reviser must never read their feedback or their trajectories: reflecting on
 * the held-out set and then scoring on it is the leakage the ticket names. A missing or malformed
 * file holds nothing out.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface GoldenSplit {
  heldout: string[];
  train: string[];
  /** how the split was decided, in words */
  rule: string;
}

export const GOLDEN_DIR = join(dirname(new URL(import.meta.url).pathname), "cases", "golden");

export function splitPath(root?: string): string {
  return root ? join(root, "reviser", "eval", "cases", "golden", "split.json") : join(GOLDEN_DIR, "split.json");
}

export function readSplit(path: string): GoldenSplit | null {
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as Partial<GoldenSplit>;
    if (!Array.isArray(v.heldout) || !Array.isArray(v.train)) return null;
    return { heldout: v.heldout.map(String), train: v.train.map(String), rule: String(v.rule ?? "") };
  } catch {
    return null;
  }
}

/** the run ids the reviser must not read; empty when there is no split */
export function heldoutRuns(root?: string): Set<string> {
  return new Set(readSplit(splitPath(root))?.heldout ?? []);
}
