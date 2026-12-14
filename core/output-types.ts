/**
 * HOW-102 — what an agent's outputs must BE, not only which keys they carry.
 *
 * `parseOutputs` (engine/executors/outputs.ts) used to check presence alone, so `null` passed,
 * and a field's `kind`/`choices` were checked only while a graph was authored
 * (core/graph-spec.ts unmatchableOperand). A builder graph with `verdict` ∈ {pass, reject} and
 * an "Otherwise" route took Otherwise — which can lead to publish — when the agent wrote
 * "PASS". This module compiles a node's writes into a type spec from the field registry (type,
 * allowed values, required = present and not null) and words a refusal the existing
 * same-session repair turn can quote.
 *
 * The types are read from `GraphDef.spec.fields` at run time, never folded into the compiled
 * `NodeDef.writes`: `shapeOf()` hashes every node's `writes` for the HOW-90 graph pin, so
 * putting kind/choices there would re-hash every spec graph and park its in-flight runs
 * `graph-changed`. A hand-written `defineGraph` graph has no registry and so no types.
 *
 * The rules are strict where routing reads the value and loose where built-ins rely on it:
 *   - choice with choices: a string spelled EXACTLY as one of them ("PASS" is refused, never
 *     normalised — a quiet fix would hide the agent's mistake from the repair turn);
 *   - choice without choices: a string;
 *   - boolean: a JSON boolean ("true" is refused); number: a finite JSON number ("3" is refused);
 *   - text: anything but null — not string-only, because a stacked publish's
 *     `publication_summary` is an object by contract (stackedPublicationProblem) and agents
 *     legitimately emit structured plans;
 *   - json: unconstrained, so it is left out of the spec entirely.
 *
 * Node-free: the browser bundle reaches core/template.ts, which imports the types from here.
 */
import type { FieldKind, FieldSpec } from "./graph-spec";

/** One write's type — the slice of its FieldSpec the contract and the check need. */
export interface OutputType {
  kind: FieldKind;
  /** `choice` only, and only when non-empty */
  choices?: string[];
}

/** key → type, for the typed (non-json, registered) keys of one node's writes */
export type OutputTypes = Record<string, OutputType>;

/** The type spec for `keys` from the field registry; json and unregistered keys are omitted. */
export function outputTypesFor(fields: readonly FieldSpec[] | undefined, keys: readonly string[]): OutputTypes {
  const out: OutputTypes = {};
  if (!fields) return out;
  for (const key of keys) {
    const f = fields.find((x) => x.key === key);
    if (!f || f.kind === "json") continue;
    out[key] = f.kind === "choice" && f.choices && f.choices.length > 0 ? { kind: f.kind, choices: [...f.choices] } : { kind: f.kind };
  }
  return out;
}

const quoted = (vs: readonly string[]) => vs.map((v) => JSON.stringify(v)).join(", ");

/** What `value` is, for a refusal — JSON where it has a short spelling. */
function shown(value: unknown): string {
  if (value === undefined) return "nothing";
  const s = JSON.stringify(value);
  if (s === undefined) return typeof value;
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

/** Why `value` does not fit `t`, or null when it does. */
export function valueTypeProblem(key: string, value: unknown, t: OutputType): string | null {
  switch (t.kind) {
    case "choice":
      if (t.choices && t.choices.length > 0) {
        if (typeof value === "string" && t.choices.includes(value)) return null;
        return `${key} must be exactly one of ${quoted(t.choices)} — got ${shown(value)}`;
      }
      return typeof value === "string" ? null : `${key} must be a JSON string — got ${shown(value)}`;
    case "boolean":
      return typeof value === "boolean" ? null : `${key} must be true or false (a JSON boolean, not a string) — got ${shown(value)}`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `${key} must be a JSON number (not a string) — got ${shown(value)}`;
    case "text":
      return value === null || value === undefined ? `${key} must not be null — got ${shown(value)}` : null;
    case "json":
      return null;
  }
}

/** Every write that does not fit its type, one line each; null when all fit (or none is typed). */
export function outputTypeProblem(writes: Record<string, unknown>, types: OutputTypes | undefined): string | null {
  if (!types) return null;
  const problems: string[] = [];
  for (const [key, t] of Object.entries(types)) {
    if (!(key in writes)) continue; // presence is parseOutputs' own check
    const p = valueTypeProblem(key, writes[key], t);
    if (p) problems.push(p);
  }
  return problems.length ? problems.join("; ") : null;
}

