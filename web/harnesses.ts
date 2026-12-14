/**
 * HOW-77: the Settings screen's Harnesses section, server half.
 *
 * - `GET /api/harnesses` serves the ONE verdict (engine/harness-status.ts, which doctor prints)
 *   plus what decides a step's harness: the default, the fallback chain, every tuning.json entry
 *   that sets a harness, and the resolution order as data. The browser never re-derives any of it.
 * - `PUT /api/settings` takes `defaultHarness` / `fallbackChain`, validated here BEFORE anything
 *   is written, so a refused save leaves config.json as it was.
 * - `DELETE /api/harnesses/overrides` clears one tuning.json harness — and only the harness — even
 *   for a graph no longer in the registry, which `PUT /api/graphs/:name/tuning` (404 on an unknown
 *   graph) cannot reach. That is the stray `draft → codex` the ticket was written about.
 */
import {
  HARNESS_RESOLUTION,
  REVIEWER_RESOLUTION_NOTE,
  defaultHarness,
  harnessNames,
  isHarness,
  resolveFallbackChain,
  type HarnessName,
} from "../core/harnesses";
import type { HowdahConfig } from "../config/config";
import { loadTuning, pruneTuning, saveTuning, type TuningFile } from "../config/tuning";
import type { AllowanceSeen, HarnessStatusRow } from "../engine/harness-status";

export interface OverrideRow {
  graph: string;
  /** null: the graph-wide default */
  node: string | null;
  harness: string;
  /** false: a name no harness answers to (the resolver ignores it) */
  valid: boolean;
  /** false: the graph is not in the registry any more */
  graphExists: boolean;
}

/** every tuning.json entry that sets a harness, stray ones included — that is the point */
export function overridesInForce(tuning: TuningFile, graphExists: (name: string) => boolean): OverrideRow[] {
  const rows: OverrideRow[] = [];
  for (const [graph, t] of Object.entries(tuning ?? {})) {
    if (!t || typeof t !== "object") continue;
    const exists = graphExists(graph);
    const h = t.defaults?.harness;
    if (typeof h === "string" && h) rows.push({ graph, node: null, harness: h, valid: isHarness(h), graphExists: exists });
    for (const [node, cfg] of Object.entries(t.nodes ?? {})) {
      const nh = cfg?.harness;
      if (typeof nh === "string" && nh) rows.push({ graph, node, harness: nh, valid: isHarness(nh), graphExists: exists });
    }
  }
  return rows.sort((a, b) => a.graph.localeCompare(b.graph) || (a.node ?? "").localeCompare(b.node ?? ""));
}

/** remove only the `harness` key of one override; false when there was none */
export function clearOverride(home: string, graph: string, node: string | null): boolean {
  const all = loadTuning(home);
  const t = all[graph];
  if (!t) return false;
  const cfg = node === null ? t.defaults : t.nodes?.[node];
  if (!cfg || cfg.harness === undefined) return false;
  delete cfg.harness;
  const pruned = pruneTuning(t);
  if (Object.keys(pruned).length === 0) delete all[graph];
  else all[graph] = pruned;
  saveTuning(all, home);
  return true;
}

const unknownHarness = (name: unknown) => `unknown harness "${String(name)}" — have: ${harnessNames().join(", ")}`;

/**
 * Validate the harness half of a settings PUT and apply it to `c`. Returns the refusal, or null
 * once applied. Nothing is applied unless every field passes.
 */
export function applyHarnessSettings(body: Record<string, unknown>, c: HowdahConfig): string | null {
  let nextDefault: string | null | undefined;
  if ("defaultHarness" in body) {
    const v = body.defaultHarness;
    if (v === null || v === "") nextDefault = null;
    else if (typeof v === "string" && isHarness(v)) nextDefault = v;
    else return unknownHarness(v);
  }
  let nextChain: HarnessName[] | null | undefined;
  if ("fallbackChain" in body) {
    const v = body.fallbackChain;
    if (v === null) nextChain = null;
    else {
      if (!Array.isArray(v)) return "fallbackChain must be a list of harness names";
      if (v.length === 0) return "an empty chain means the built-in one — to never hop, leave only the default harness on";
      const seen = new Set<string>();
      for (const h of v) {
        if (typeof h !== "string" || !isHarness(h)) return unknownHarness(h);
        if (seen.has(h)) return `"${h}" is in the chain twice`;
        seen.add(h);
      }
      nextChain = v as HarnessName[];
    }
  }
  if (nextDefault === null) delete c.defaultHarness;
  else if (nextDefault !== undefined) c.defaultHarness = nextDefault;
  if (nextChain === null) delete c.fallbackChain;
  else if (nextChain !== undefined) c.fallbackChain = nextChain;
  return null;
}

export interface HarnessesView {
  checked_at: string;
  harnesses: Array<HarnessStatusRow & { allowance?: AllowanceSeen }>;
  default: { configured?: string; env?: string; effective: HarnessName };
  chain: { configured?: string[]; effective: HarnessName[] };
  overrides: OverrideRow[];
  resolution: typeof HARNESS_RESOLUTION;
  reviewer_note: string;
}

export function harnessesView(input: {
  checkedAt: string;
  statuses: readonly HarnessStatusRow[];
  allowance: Partial<Record<HarnessName, AllowanceSeen>>;
  config: HowdahConfig;
  env: string | undefined;
  overrides: OverrideRow[];
}): HarnessesView {
  const { config } = input;
  const env = input.env && input.env !== "" ? input.env : undefined;
  return {
    checked_at: input.checkedAt,
    harnesses: input.statuses.map((row) => {
      const a = input.allowance[row.name];
      return a ? { ...row, allowance: a } : { ...row };
    }),
    default: {
      ...(config.defaultHarness ? { configured: config.defaultHarness } : {}),
      ...(env ? { env } : {}),
      effective: defaultHarness(config.defaultHarness, env),
    },
    chain: {
      ...(config.fallbackChain ? { configured: config.fallbackChain } : {}),
      effective: resolveFallbackChain(config.fallbackChain),
    },
    overrides: input.overrides,
    resolution: HARNESS_RESOLUTION,
    reviewer_note: REVIEWER_RESOLUTION_NOTE,
  };
}
