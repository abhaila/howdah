/**
 * HOW-77: Settings → Harnesses. Which harness a step runs on was decided in three places the
 * viewer never showed together — config.json's default and fallback chain, tuning.json's
 * overrides, and whether each CLI is installed and logged in (until now only `howdah doctor`
 * said). A `draft → codex` override and a false "allowance exhausted" sent runs to a codex that
 * was not logged in, and the fix was hand-editing two JSON files. This section is all of it in
 * one place:
 *
 *   Status          the server's verdict (`GET /api/harnesses`, the function doctor prints) —
 *                   never re-derived here. A CLI that is not logged in shows the exact command:
 *                   the page cannot log in for you, there is no terminal.
 *   Default         `defaultHarness`, saved with the page's Save.
 *   Fallback chain  `fallbackChain`, in order, each harness on or off; a harness that is not set
 *                   up cannot be turned ON (it can still be turned off), and the consequence is
 *                   said in a sentence computed from the draft — "off for all but the default"
 *                   means the run parks rather than hopping.
 *   Overrides       every tuning.json entry that sets a harness, so none can hide; each can be
 *                   cleared. Editing stays on the graph screen, where tuning lives.
 *   Where it lands  the resolution order, rendered from the server's data — no literal here, so
 *                   it cannot drift from resolveAgentConfig (engine/harness-resolution.test.ts).
 *
 * Shape and words carry state; no amber (amber means a run is waiting on you, and nothing else).
 */
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, CircleCheck, CircleDashed, CircleHelp, CircleX, Copy, RotateCw, X } from "lucide-react";
import type { HarnessesDto, HarnessStatusRowDto } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SectionLabel } from "@/components/ui/section-label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { useToast } from "@/components/ui/toast";
import { CODE, FieldError, Hint, Section } from "./frame";

export interface HarnessSettings {
  defaultHarness?: string | null;
  fallbackChain?: string[] | null;
}

const AUTH_WORDS: Record<HarnessStatusRowDto["auth"], string> = {
  in: "Logged in",
  out: "Not logged in",
  unknown: "Could not tell",
  "not-probed": "Not probed on its own",
};

const ALLOWANCE_WORDS: Record<NonNullable<HarnessStatusRowDto["allowance"]>["state"], string> = {
  ok: "Allowance available",
  exhausted: "Allowance run out",
  unreachable: "Allowance could not be read",
  unavailable: "Allowance not reported",
};

function AuthGlyph({ row }: { row: HarnessStatusRowDto }) {
  // the SHAPE is the state: a check, a cross, a question, a dashed ring for "not here"
  if (row.installed === false) return <CircleDashed aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (row.auth === "in") return <CircleCheck aria-hidden className="size-3.5 shrink-0 text-[var(--status-done)]" />;
  if (row.auth === "out") return <CircleX aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  return <CircleHelp aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function allowanceLine(a: NonNullable<HarnessStatusRowDto["allowance"]>): string {
  const parts = [ALLOWANCE_WORDS[a.state]];
  if (a.remaining !== undefined) parts.push(`${Math.round(a.remaining * 100)}% left`);
  if (a.resets_at) {
    const at = new Date(a.resets_at);
    if (!Number.isNaN(at.getTime())) parts.push(`resets ${at.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`);
  }
  if (a.limit_type) parts.push(`(${a.limit_type.replace(/_/g, " ")} window)`);
  return `${parts.join(", ")} — last seen in run ${a.run}`;
}

function StatusRow({ row }: { row: HarnessStatusRowDto }) {
  const installed = row.installed === null ? "No CLI of its own" : row.installed ? (row.version ?? "Installed") : `Not on PATH — install ${row.binary}`;
  return (
    <li data-harness={row.name} data-auth={row.auth} data-usable={row.usable ? "yes" : "no"} className="flex flex-col gap-1 border-b border-border py-2 text-sm leading-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{row.name}</span>
        <Badge variant="outline">{row.tier}</Badge>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">{installed}</span>
      </div>
      {row.installed !== false && (
        <div className="flex flex-wrap items-center gap-2">
          <AuthGlyph row={row} />
          <span data-slot="auth">{AUTH_WORDS[row.auth]}</span>
          {row.auth === "out" && (
            <>
              <span className="text-muted-foreground">— run</span>
              <code data-slot="login" className={CODE}>{row.login}</code>
              <CopyCommand text={row.login} what={row.name} />
            </>
          )}
          {row.auth === "unknown" && row.reason && <span className="text-muted-foreground">— {row.reason.replace(/^could not tell — /, "")}</span>}
          {row.auth === "not-probed" && row.reason && <span className="text-muted-foreground">— {row.reason}</span>}
        </div>
      )}
      {row.allowance && <span data-slot="allowance" className="text-muted-foreground [overflow-wrap:anywhere]">{allowanceLine(row.allowance)}</span>}
    </li>
  );
}

function CopyCommand({ text, what }: { text: string; what: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const name = copied ? `Copied the ${what} login command` : `Copy the ${what} login command`;
  return (
    <Tooltip content={name} side="top" align="center">
      <Button variant="ghost" size="icon-sm" aria-label={name} onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false)); }}>
        {copied ? <Check /> : <Copy />}
      </Button>
    </Tooltip>
  );
}

/** the harnesses a chain may name, in the order the list shows: chain members first */
function initialOrder(status: HarnessesDto, chain: readonly string[]): string[] {
  const choosable = status.harnesses.filter((h) => h.tier !== "internal").map((h) => h.name);
  const first = chain.filter((h) => choosable.includes(h));
  return [...first, ...choosable.filter((h) => !first.includes(h))];
}

/** the chain the draft holds — the saved one, else what the server says is in force */
export function draftChain(s: HarnessSettings, status: HarnessesDto): string[] {
  return s.fallbackChain ?? status.chain.configured ?? status.chain.effective;
}

/** the harness a run starts on, given the draft: HOWDAH_HARNESS wins, then the draft's default */
export function draftDefault(s: HarnessSettings, status: HarnessesDto): string {
  return status.default.env ?? (s.defaultHarness || "claude");
}

/** chain members a hop would be skipped over, because they are not set up */
export function unusableInChain(chain: readonly string[], status: HarnessesDto): string[] {
  return chain.filter((h) => status.harnesses.find((r) => r.name === h)?.usable === false);
}

export function HarnessesSection({ s, setS, status, failed, onRecheck, rechecking, onCleared }: {
  s: HarnessSettings;
  setS: (next: HarnessSettings) => void;
  status: HarnessesDto | null;
  failed: boolean;
  onRecheck: () => void;
  rechecking: boolean;
  onCleared: () => void;
}) {
  const { toast } = useToast();
  const [order, setOrder] = useState<string[] | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const moveButtons = useRef(new Map<string, HTMLButtonElement | null>());
  const [focusAfterMove, setFocusAfterMove] = useState<string | null>(null);
  useEffect(() => {
    if (status && order === null) setOrder(initialOrder(status, draftChain(s, status)));
  }, [status]);
  useEffect(() => {
    if (!focusAfterMove) return;
    const [name, dir] = focusAfterMove.split(":");
    const want = moveButtons.current.get(`${name}:${dir}`);
    const other = moveButtons.current.get(`${name}:${dir === "up" ? "down" : "up"}`);
    (want && !want.disabled ? want : other)?.focus();
    setFocusAfterMove(null);
  }, [focusAfterMove]);

  if (failed) return (
    <Section title="Harnesses">
      <FieldError>Could not check the harnesses — the viewer's server did not answer.</FieldError>
      <Button variant="outline" size="sm" className="self-start" onClick={onRecheck}><RotateCw />Try again</Button>
    </Section>
  );
  if (!status || !Array.isArray(status.harnesses) || order === null) return (
    <Section title="Harnesses">
      <div role="status" aria-busy="true" className="flex flex-col gap-1.5"><span className="sr-only">Checking the harnesses</span><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /></div>
    </Section>
  );

  const byName = new Map(status.harnesses.map((h) => [h.name, h]));
  const chain = draftChain(s, status);
  const on = new Set(chain);
  const def = draftDefault(s, status);
  const writeChain = (nextOrder: string[], nextOn: Set<string>) => {
    const next = nextOrder.filter((h) => nextOn.has(h));
    setS({ ...s, fallbackChain: next.length ? next : [def] });
  };
  const toggle = (name: string, checked: boolean) => {
    const nextOn = new Set(on);
    if (checked) nextOn.add(name);
    else nextOn.delete(name);
    writeChain(order, nextOn);
  };
  const move = (name: string, by: -1 | 1) => {
    const i = order.indexOf(name);
    const j = i + by;
    if (i < 0 || j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j]!, next[i]!];
    setOrder(next);
    writeChain(next, on);
    setFocusAfterMove(`${name}:${by < 0 ? "up" : "down"}`);
  };
  const hops = order.filter((h) => on.has(h) && h !== def);
  const skipped = unusableInChain(hops, status);
  const choosable = status.harnesses.filter((h) => h.tier !== "internal" || h.name === s.defaultHarness);
  const clear = async (graph: string, node: string | null) => {
    const key = `${graph}:${node ?? ""}`;
    setClearing(key);
    const r = await fetch("/api/harnesses/overrides", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ graph, node }) }).catch(() => null);
    setClearing(null);
    toast(r?.ok ? `Cleared the harness override on ${graph}${node ? ` · ${node}` : ""}` : "Could not clear the override", r?.ok ? "default" : "error");
    onCleared();
  };

  return (
    <Section title="Harnesses" description="Which agent CLI each step runs on, and what happens when one runs out. The default and the fallback chain are saved with Save.">
      <div data-slot="harness-status" className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <SectionLabel as="h3">Status</SectionLabel>
          <Button variant="outline" size="sm" loading={rechecking} onClick={onRecheck}>{!rechecking && <RotateCw />}Re-check</Button>
        </div>
        <ul className="m-0 flex list-none flex-col p-0">
          {status.harnesses.map((row) => <StatusRow key={row.name} row={row} />)}
        </ul>
        <Hint>The same check <code className={CODE}>howdah doctor</code> runs. The page can't log a CLI in for you, because there's no terminal: run the command shown, then Re-check.</Hint>
      </div>

      <div data-slot="harness-default" className="flex flex-col gap-1">
        <Label>
          Default harness
          <Select value={s.defaultHarness ?? ""} onChange={(e) => setS({ ...s, defaultHarness: e.target.value || null })}>
            <option value="">Built-in (claude)</option>
            {choosable.map((h) => <option key={h.name} value={h.name}>{h.usable ? h.name : `${h.name} — ${h.installed === false ? "not installed" : AUTH_WORDS[h.auth].toLowerCase()}`}</option>)}
          </Select>
        </Label>
        <Hint>
          What a step runs on when nothing else names a harness. <code className={CODE}>HOWDAH_HARNESS</code> overrides it for a single run.
          {status.default.env && <> It is set to <code className={CODE}>{status.default.env}</code> for this viewer's runs, so that wins.</>}
        </Hint>
      </div>

      <div data-slot="harness-chain" className="flex flex-col gap-1">
        <SectionLabel as="h3">Fallback chain</SectionLabel>
        <ol className="m-0 flex list-none flex-col p-0">
          {order.map((name, i) => {
            const row = byName.get(name);
            const isOn = on.has(name);
            const blocked = row?.usable === false && !isOn;
            return (
              <li key={name} data-chain={name} data-on={isOn ? "yes" : "no"} className="flex min-h-9 flex-wrap items-center gap-2 border-b border-border py-1 text-sm">
                <Checkbox label={name} checked={isOn} disabled={blocked} onChange={(e) => toggle(name, e.target.checked)} />
                {row?.usable === false && <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{row.reason ?? "not set up"}</span>}
                <span className="ml-auto flex gap-1">
                  <Button ref={(b) => { moveButtons.current.set(`${name}:up`, b); }} variant="ghost" size="icon-sm" aria-label={`Move ${name} up`} disabled={i === 0} onClick={() => move(name, -1)}><ArrowUp /></Button>
                  <Button ref={(b) => { moveButtons.current.set(`${name}:down`, b); }} variant="ghost" size="icon-sm" aria-label={`Move ${name} down`} disabled={i === order.length - 1} onClick={() => move(name, 1)}><ArrowDown /></Button>
                </span>
              </li>
            );
          })}
        </ol>
        <p data-slot="chain-sentence" className="m-0 text-sm leading-5 text-foreground">
          {hops.length === 0
            ? `When ${def} runs out of allowance, the run parks and waits for you — it does not hop to another harness.`
            : `When ${def} runs out of allowance, the step is retried on ${hops.join(", then ")}.`}
          {skipped.length > 0 && <span className="text-muted-foreground">{` ${skipped.join(" and ")} ${skipped.length === 1 ? "isn't" : "aren't"} set up, so a hop skips ${skipped.length === 1 ? "it" : "them"}.`}</span>}
        </p>
      </div>

      <div data-slot="harness-overrides" className="flex flex-col gap-1">
        <SectionLabel as="h3" count={status.overrides.length || undefined}>Overrides in force</SectionLabel>
        {status.overrides.length === 0 ? (
          <Hint>No graph or step overrides a harness.</Hint>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0">
            {status.overrides.map((o) => {
              const key = `${o.graph}:${o.node ?? ""}`;
              const where = `${o.graph} · ${o.node ?? "every step"}`;
              return (
                <li key={key} data-override={key} className="flex min-h-9 flex-wrap items-center gap-2 border-b border-border py-1 text-sm">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <span className="font-medium text-foreground">{where}</span>
                    <span className="text-muted-foreground"> → </span>
                    <code className={CODE}>{o.harness}</code>
                    {!o.valid && <span className="text-muted-foreground"> — not a harness, so it is ignored</span>}
                    {!o.graphExists && <span className="text-muted-foreground"> — this graph no longer exists</span>}
                  </span>
                  <Button variant="outline" size="sm" loading={clearing === key} aria-label={`Clear the harness override on ${where}`} onClick={() => void clear(o.graph, o.node)}>{clearing !== key && <X />}Clear</Button>
                </li>
              );
            })}
          </ul>
        )}
        <Hint>Set in tuning.json from a graph's screen, which is where to change one. Clear removes only the harness; the step's other settings stay.</Hint>
      </div>

      <div data-slot="harness-resolution" className="flex flex-col gap-1">
        <SectionLabel as="h3">Where a step's harness comes from</SectionLabel>
        <Hint>The first of these that names one wins:</Hint>
        <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-sm leading-5">
          {status.resolution.map((l) => (
            <li key={l.id} data-layer={l.id}><span className="font-medium text-foreground">{l.label}.</span> <span className="text-muted-foreground">{l.detail}</span></li>
          ))}
        </ol>
        {status.reviewer_note && <Hint>{status.reviewer_note}</Hint>}
      </div>
    </Section>
  );
}
