/**
 * "Since accept" (HOW-100 Fix step 6): what each version of a prompt has done in real runs, so
 * an accepted revision is judged by its outcomes and not only by the eval that let it in.
 *
 * Read from `GET /api/prompts/:id/by-version` (prompts/library.ts `versionOutcomes`) only when a
 * proposal is opened — the queue itself never scans run logs. Every figure is over CLEAN runs —
 * runs nobody steered, jumped, answered, waived or carried past an infrastructure failure
 * (log/intervention.ts) — and carries its n and a 95% interval, because three runs and thirty
 * runs at "67%" are not the same claim. What was left out is said in words beneath, including
 * the runs from before HOW-100 whose logs cannot say whether anyone intervened: those are
 * unknown, never counted as clean.
 *
 * Built from the existing primitives only (KeyValue, Hint, Section) — no new CSS.
 */
import { useEffect, useState } from "react";
import type { VersionOutcome, VersionOutcomes } from "../../../prompts/library";
import { getJSON } from "@/lib/net";
import { fmtWhen } from "@/lib/format";
import { KeyValue } from "@/components/ui/key-value";
import { Hint, Section } from "./frame";

const pctOf = (x: number) => `${Math.round(x * 100)}%`;
const money = (x: number | null) => (x === null ? "—" : `$${x < 0.01 && x > 0 ? x.toFixed(4) : x.toFixed(2)}`);
const num = (x: number | null) => (x === null ? "—" : String(Math.round(x * 100) / 100));

export function successText(v: VersionOutcome): string {
  const s = v.success;
  if (s.n === 0) return "no clean runs yet";
  return `${s.k}/${s.n} clean runs succeeded${s.ci95 ? ` (95% CI ${pctOf(s.ci95[0])}–${pctOf(s.ci95[1])})` : ""}`;
}

export function loopsText(v: VersionOutcome): string {
  const l = v.loops;
  if (l.n === 0 || l.mean === null) return "—";
  return `${num(l.mean)} extra visits per run${l.ci95 ? ` (95% CI ${num(l.ci95[0])}–${num(l.ci95[1])})` : ""} · n ${l.n}`;
}

export function costText(v: VersionOutcome): string {
  const c = v.cost;
  const partial = c.partial ? ` (+${c.partial} with incomplete cost, not averaged in)` : "";
  if (c.n === 0) return c.partial ? `no complete cost${partial}` : "—";
  return `median ${money(c.median)} · mean ${money(c.mean)}${c.ci95 ? ` (95% CI ${money(c.ci95[0])}–${money(c.ci95[1])})` : ""} · n ${c.n}${partial}`;
}

/** "5 runs used this version; left out: 2 rescued (1 steered, 1 replied); 1 from before HOW-100…" */
export function leftOutText(v: VersionOutcome): string | null {
  const parts: string[] = [];
  if (v.intervened) {
    const kinds = Object.entries(v.intervened_by).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
    parts.push(`${v.intervened} rescued${kinds.length ? ` (${kinds.join(", ")})` : ""}`);
  }
  if (v.unknown) parts.push(`${v.unknown} from before HOW-100, so unknown whether anyone intervened`);
  if (v.pending) parts.push(`${v.pending} still running`);
  return parts.length ? `${v.runs} run${v.runs === 1 ? "" : "s"} used this version; left out: ${parts.join("; ")}.` : null;
}

function isOutcomes(x: unknown): x is VersionOutcomes {
  return typeof x === "object" && x !== null && Array.isArray((x as VersionOutcomes).versions);
}

export function SinceAccept({ id, from, accepted, proposed }: { id: string; from: number; accepted: boolean; proposed: number }) {
  const [data, setData] = useState<VersionOutcomes | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setData(null);
    setFailed(false);
    getJSON<unknown>(`/api/prompts/${encodeURIComponent(id)}/by-version`)
      .then((d) => (isOutcomes(d) ? setData(d) : setFailed(true)))
      .catch(() => setFailed(true));
  }, [id]);

  const heading = accepted ? "Since accept" : "The version it would replace";
  const description = accepted
    ? `Outcomes by version of ${id} in real runs — clean runs only, each figure with its n and a 95% interval.`
    : "Not accepted yet. These are the current version's outcomes in real runs — the baseline this revision would be judged against after accept.";
  if (failed) return <Section title={heading}><Hint>Outcomes by version did not load.</Hint></Section>;
  if (!data) return <Section title={heading}><Hint>Loading outcomes by version…</Hint></Section>;
  const shown = data.versions.filter((v) => (accepted ? v.version >= from : v.version === from));
  return (
    <Section title={heading} description={description}>
      {shown.length === 0 ? (
        <Hint>{accepted ? `No run has rendered v${from} or later of ${id} yet.` : `No run has rendered v${from} of ${id} yet.`}</Hint>
      ) : (
        <div data-slot="since-accept" className="flex flex-col gap-4">
          {shown.map((v) => {
            const left = leftOutText(v);
            const role = accepted ? (v.version === proposed ? " — this proposal" : v.version === from ? " — before it" : "") : " — current";
            const label = `v${v.version}${role}${v.accepted_at ? `, accepted ${fmtWhen(v.accepted_at)}` : ""}`;
            return (
              <div key={v.version} data-slot="since-accept-version" className="flex flex-col gap-1">
                <p className="m-0 text-sm font-semibold leading-5 text-foreground">{label}</p>
                <KeyValue
                  labelWidth={112}
                  items={[
                    { label: "Success", value: successText(v) },
                    { label: "Reject loops", value: loopsText(v) },
                    { label: "Cost per run", value: costText(v) },
                  ]}
                />
                {left && <Hint>{left}</Hint>}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
