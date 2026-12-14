/**
 * HOW-100 (Fix step 3): did a human — or the machinery under the agent — rescue this run?
 *
 * shaping.md:124 requires that a human rescue is never scored against (or for) a prompt. A
 * terminal `prompt-outcome` therefore carries `interventions`, computed here from the run's own
 * log at the moment the run ends (engine/run.ts attributeTerminal). `[]` is a CLEAN run; an
 * absent field (every log written before HOW-100) is UNKNOWN and is never read as clean —
 * `interventionClean` is the one place that rule is written.
 *
 * The kinds, all derived from events the log already holds (no sidecar, invariant 1):
 *   steered        `operator-steered` / `soft-stop-requested` — a human changed the turn's course
 *   jumped         `operator-jump` — a human moved the run
 *   replied        a human answered a park that is not a designed-in gate, or retried one: an
 *                  operator `attention-resolved` (permission allows included — strict), or a
 *                  resume resolving a `prompt`-class park (a failed attempt someone pressed
 *                  Retry on). Approvals, answers to an asking step and acceptance gates are the
 *                  graph working as designed, not rescues.
 *   waived         `acceptance-waived`
 *   infrastructure the run was carried past a failure that was not the prompt's: a runner crash,
 *                  a human attesting to an ambiguous effect, or an `infrastructure`-class park
 *
 * `PARK_CLASS` is an exhaustive Record over ParkCode, so a new park code is a compile error here
 * until someone decides which of the three it is.
 */
import type { LoggedEvent, ParkCode, RunEvent } from "./events";
import { resolutionSource } from "./events";

export type InterventionKind = "steered" | "jumped" | "replied" | "waived" | "infrastructure";

/** the order kinds are reported in — fixed, so equal sets compare equal */
export const INTERVENTION_KINDS: readonly InterventionKind[] = ["steered", "jumped", "replied", "waived", "infrastructure"];

/**
 * What a park means for scoring:
 *   infrastructure  not the prompt's doing (auth, an engine/executor throw, a graph change…)
 *   prompt          the agent's work stopped; a human getting it moving again is a rescue
 *   gate            designed-in human control (approval, an asking step, an acceptance gate)
 */
export type ParkClass = "infrastructure" | "prompt" | "gate";

export const PARK_CLASS: Record<ParkCode, ParkClass> = {
  "attempt-failed": "prompt",
  "harness-unauthenticated": "infrastructure",
  "context-exhausted": "prompt",
  stuck: "prompt",
  "turn-timeout": "prompt",
  "tools-unsupported": "infrastructure",
  "executor-threw": "infrastructure",
  "max-visits": "prompt",
  "no-edge": "prompt",
  "max-steps": "prompt",
  "ambiguous-effect": "infrastructure",
  "awaiting-approval": "gate",
  "approval-missing": "gate",
  "stale-base": "infrastructure",
  "paused-by-operator": "prompt",
  "acceptance-unmet": "gate",
  "no-progress": "prompt",
  "repair-stalled": "prompt",
  "graph-changed": "infrastructure",
  "engine-error": "infrastructure",
  "feature-unclaimed": "infrastructure",
  "awaiting-answer": "gate",
};

function parkClass(code: string | undefined): ParkClass | null {
  if (code === undefined) return null; // a mid-turn ask (permission / question): no class
  return Object.prototype.hasOwnProperty.call(PARK_CLASS, code) ? PARK_CLASS[code as ParkCode] : "prompt";
}

/** Every intervention the log records, in INTERVENTION_KINDS order. `[]` = a clean run. */
export function runInterventions(events: readonly (LoggedEvent | RunEvent)[]): InterventionKind[] {
  const seen = new Set<InterventionKind>();
  /** the latest raise per node@visit, so a resolution knows what it answered */
  const raised = new Map<string, string | undefined>();
  for (const e of events) {
    switch (e.type) {
      case "operator-steered":
      case "soft-stop-requested":
        seen.add("steered");
        break;
      case "operator-jump":
        seen.add("jumped");
        break;
      case "acceptance-waived":
        seen.add("waived");
        break;
      case "runner-crashed":
      case "side-effect-resolved":
        seen.add("infrastructure");
        break;
      case "attention-raised": {
        raised.set(`${e.node}@${e.visit}`, e.code);
        if (parkClass(e.code) === "infrastructure") seen.add("infrastructure");
        break;
      }
      case "attention-resolved": {
        const key = `${e.node}@${e.visit}`;
        if (!raised.has(key)) break; // a resolution with no raise on record answers nothing
        const cls = parkClass(raised.get(key));
        raised.delete(key);
        if (cls === "gate" || cls === "infrastructure") break;
        if (resolutionSource(e) === "operator") seen.add("replied");
        else if (cls === "prompt") seen.add("replied"); // a human pressed Retry on a stopped step
        break;
      }
    }
  }
  return INTERVENTION_KINDS.filter((k) => seen.has(k));
}

/** true clean, false intervened, null UNKNOWN (a log from before HOW-100 — never clean) */
export function interventionClean(interventions: readonly InterventionKind[] | undefined): boolean | null {
  if (interventions === undefined) return null;
  return interventions.length === 0;
}
