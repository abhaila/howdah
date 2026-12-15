/**
 * Chat — the central pane (HOW-25, rebuilt in HOW-27). One conversation: what each step was
 * asked to do, what the agent said and did, what it asked YOU, what you answered, and what the
 * step published.
 *
 * HOW-25 filed this because "we don't follow the normal chat flow" — a run that asked a
 * question had nowhere to show it. HOW-27 is the same complaint one level up: the pane still
 * did not READ like an agentic chat, and two things were why.
 *
 * ONE TIMELINE, NOT TWO TABS. The pane used to split Transcript and Ask across a `PanelTabs`,
 * and only the Ask half had a composer — so the surface you actually watch had no input at all,
 * and asking anything hid the thing you were asking about. There is now one scrolling
 * transcript with the composer permanently at its foot, and your own questions land in that
 * same timeline as their own rows. The tab is gone, not moved.
 *
 * THE READER'S POSITION IS HELD. `.chat-log { overflow-y: auto }` scrolled, and that is all it
 * did: output arriving mid-read yanked you away, and there was no way back to the live edge but
 * to drag. That is `components/ui/message-scroller` now — auto-scroll only while you are
 * already at the edge, position kept when you are not, a turn boundary anchoring with the
 * previous turn still peeking above it, and a control that returns you to the bottom. Every
 * step is a `scrollAnchor`, because a step IS the turn boundary here.
 *
 * WHAT THE COMPOSER DOES, AND WHAT IT DELIBERATELY DOES NOT. It asks the read-only question
 * route about this run. It does NOT reply to the agent, even though one box that silently
 * changes target on whether the run is parked would look more like the CLIs: `ask` spends
 * tokens on a fresh read-only agent and `reply` unparks a live run and cannot be taken back.
 * A box that does either depending on state is a box that sends the wrong one. Answering the
 * run stays where HOW-25 put it — inline, at the foot of the transcript, on the standing ask's
 * own card, which is where the question is.
 *
 * On the AI SDK suggestion in HOW-25's ticket, which still stands: `@shadcn/helpers`'
 * `createChat()` is a mock ChatTransport for demos, and the chat COMPONENTS live in AI
 * Elements, which pulls Radix (ScrollArea, Collapsible, DropdownMenu, Tooltip) plus a
 * markdown/syntax stack. `useChat` wants a UI-message-stream endpoint, which an append-only run
 * log is not and should not become — a transcript is a REPLAYED LOG, not a live LLM
 * conversation. What was worth taking is the MESSAGE-PARTS shape, and howdah already had it:
 * `log/coalesce.ts` TurnPart is text / thinking / tool_call / tool_result. `message-scroller`
 * is the opposite trade and that is why it is here: `@shadcn/react` is 20KB with no runtime
 * dependencies and no primitives library under it.
 *
 * HOW-30 is the same complaint a third time, this time about how it LOOKED, with t3.chat as
 * the reference. What was taken is structure, not skin (howdah's radii and palette stay):
 * one centred reading column instead of 1500px lines; a run of adjacent tool calls folded into
 * one "Used N tools" line so the agent's sentences are what the eye lands on; a step as a
 * section break rather than a floating chip; scroll pins that never sit on top of the text
 * (Top in the toolbar, Latest a labelled pill); and a composer drawn as a card with its send
 * control inside it, because a flat input with nothing to press read as disabled.
 *
 * Tool work is drawn by activity.tsx's `beatsOf` + `ToolBeat` — the same renderer the Steps
 * pane uses, not a second one, so a failed tool still opens itself here.
 *
 * HOW-68 is the fourth pass, and the first that measured: the transcript had 240px of a 900px
 * window when a long ask was standing, and at 1024×700 nothing in the pane scrolled at all.
 * What changed, each from DESIGN.md:
 *   THE TRANSCRIPT IS THE BODY. Everything fixed around it is one line — a 36px toolbar above,
 *   a single-line composer below — and the scroller (the vendored viewport, still the only
 *   overflow context in the pane) gets every other pixel. The standing ask is INSIDE it, at
 *   the foot, so however long the ask is it is reached by scrolling.
 *   THE ASK IS SAID ONCE. The engine's `attention-raised` for the park that is still standing
 *   is no longer also printed as a transcript row directly above the card that carries it.
 *   THE SUGGESTIONS ARE CHIPS IN THE COMPOSER, not three cards 90px tall above it.
 *   ONE VOICE: the step heading is the step's id in mono (you paste it) with its place and
 *   duration in the reading face; no uppercase eyebrow anywhere.
 *   KEYS: `E` expands or collapses every tool call, `/` puts the caret in the composer; both
 *   are rows in `lib/shortcuts.ts`, so `?` lists them.
 *   Steering is not the alarm, so steer mode is no longer drawn in amber.
 *
 * Model output stays UNTRUSTED INPUT: an answer's citations are matched against a whitelist of
 * this run's own node@visit keys and rendered as TEXT, never markup. That rule predates both
 * rewrites and is unchanged.
 */
import { useMemo, useRef, useState } from "react";
import { FileOutput, UserRound, HelpCircle, ChevronsDownUp, ChevronsUpDown, ArrowUp, ArrowDown, Hourglass, GitBranch, Navigation } from "lucide-react";
import { submitOnEnter } from "@/lib/keys";
import { fmtDur } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Kbd } from "@/components/ui/kbd";
import type { RunDetail, TurnState } from "../../derive";
import { citeParts } from "../../cite";
import { AgentProse, beatsOf, groupBeats, ToolBeat, ToolGroup, ToolDisclosureContext, TurnNote } from "./activity";
import { Button } from "@/components/ui/button";
import { StandingAsk } from "./ask";
import { ProgressPanel, steerableTurn } from "./progress";
import { EvidenceStrip } from "./evidence";
import { AcceptanceCard } from "./acceptance";
import { DraftCard } from "./draft";
import { DRAFT_GRAPH } from "../../../core/catalog";
import type { LiveGit } from "../../live-git";
import { stageOf, type Stage } from "../../stages";
import { STAGE_WORD } from "../swarm/runs";
import { Chip } from "@/components/ui/chip";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";

/**
 * A starting question (HOW-30): a short title that says what kind of question it is, the
 * specific thing it is about, and the exact question that is sent. HOW-68 draws each as a
 * small chip inside the composer rather than a card above it — three cards cost the
 * transcript 90px of a 640px window to offer three shortcuts.
 */
export interface Suggestion {
  kind: "waiting" | "failed" | "changed";
  title: string;
  detail: string;
  question: string;
}

export function suggestionsFor(detail: RunDetail, ask: RunDetail["ask"]): Suggestion[] {
  const out: Suggestion[] = [];
  if (ask) out.push({ kind: "waiting", title: "What is it waiting for?", detail: `${ask.node}@${ask.visit}`, question: "What is it waiting for?" });
  // HOW-48: a step the operator soft-stopped did what it was asked — it did not "fail"
  const stoppedByYou = (t: { node: string; visit: number }) =>
    detail.ask?.code === "paused-by-operator" && detail.ask.node === t.node && detail.ask.visit === t.visit;
  const failed = detail.timeline.find((t) => t.status === "failed" && !stoppedByYou(t));
  if (failed) {
    const key = `${failed.node}@${failed.visit}`;
    out.push({ kind: "failed", title: "Why did it fail?", detail: key, question: `Why did ${key} fail?` });
  }
  const rewritten = detail.context.find((c) => c.writes.length > 1);
  if (rewritten)
    out.push({ kind: "changed", title: "What changed?", detail: `${rewritten.key}, written ${rewritten.writes.length} times`, question: `What changed in ${rewritten.key}?` });
  return out.slice(0, 3);
}

/** one message in the transcript — the parts model, in the order the run produced them */
export type ChatMessage =
  | {
      kind: "step"; key: string; node: string; visit: number; index: number; prompt: { id: string; version: number; read: string[] } | null;
      /** how the step ended, and how long it took — null while it is still running */
      status: RunDetail["timeline"][number]["status"]; duration_ms: number | null;
      /** HOW-73: this turn is a branch, running at once with its siblings in this parallel step */
      parallel?: string;
    }
  | { kind: "beats"; key: string; beats: ReturnType<typeof beatsOf>; state: TurnState | undefined }
  | { kind: "steer"; key: string; steer: RunDetail["steers"][number] }
  | { kind: "evidence"; key: string; entry: RunDetail["evidence"][number] }
  | { kind: "asked"; key: string; reason: string }
  | { kind: "answered"; key: string; text: string }
  | { kind: "wrote"; key: string; keys: string[] }
  /** HOW-57: `git:restack` replayed the branch onto a moved or merged base */
  | { kind: "restacked"; key: string; text: string }
  /** HOW-159: where the run entered a stage (`withStages`); `asking` = the run is waiting on you in it */
  | { kind: "stage"; key: string; stage: Stage; asking: boolean };

/** one exchange with the read-only question route — the operator's own side-conversation */
type AskTurn = { q: string; a: string | null; error?: string; cost?: number };

/**
 * Fold the read model into one ordered transcript. Pure and exported so the ordering is
 * testable without a DOM: everything it needs is already derived (`timeline`, `turns`,
 * `renders`, `log_rows`, `context`) — nothing here re-walks the log.
 *
 * Steps come in timeline order. Inside a step: the prompt that opened it, then what the agent
 * said and did, then the exchanges with you, then what it published. The operator's turns sit
 * after the agent's beats rather than being threaded into them by timestamp — a mid-turn
 * answer is ALREADY in the beats (the executor logs it as the tool result it became), so
 * splicing by time would show the same answer twice and read worse than it looks.
 */
export function conversation(detail: RunDetail): ChatMessage[] {
  const out: ChatMessage[] = [];
  // An approval step parks without consuming a visit, so the timeline can carry the SAME
  // node@visit twice (parked, then decided). It is one step: drawn once, as its latest row.
  // Drawn twice, every message under it repeated and React was handed duplicate keys.
  const latest = new Map<string, number>();
  for (const [i, row] of detail.timeline.entries()) latest.set(`${row.node}@${row.visit}`, i);
  for (const [i, row] of detail.timeline.entries()) {
    const key = `${row.node}@${row.visit}`;
    if (latest.get(key) !== i) continue;
    const render = detail.renders.find((r) => r.node === row.node && r.visit === row.visit);
    out.push({
      kind: "step",
      key: `step:${key}`,
      node: row.node,
      visit: row.visit,
      index: i + 1,
      status: row.status,
      duration_ms: row.duration_ms ?? null,
      prompt: render ? { id: render.prompt, version: render.prompt_version, read: Object.keys(render.context_read) } : null,
      ...(row.parallel ? { parallel: row.parallel.node } : {}),
    });

    const mine = detail.turns.filter((t) => t.node === row.node && t.visit === row.visit);
    const beats = mine.flatMap((t) => beatsOf(t.parts));
    // HOW-46: whether this turn is live, waiting on an ask, or died is the READ MODEL's call
    // (derive.ts deriveTurnStates), not this pane's. Deciding it here twice — once with the
    // HOW-25 ask exception and once without — is how a live turn came to read as "died".
    // HOW-47: a steer is drawn WHERE IT LANDED. A delivered one splits the step's beats right
    // after the tool call whose result it rode in on — that is the point the agent read it —
    // and one still pending (or carried on to a later step) closes the step's agent work.
    const steers = detail.steers.filter((st) => st.node === row.node && st.visit === row.visit);
    const placed = steers
      .map((st) => ({ st, at: st.delivered?.after_tool_id ? beats.findIndex((b) => b.kind === "tool" && b.part.tool_id === st.delivered!.after_tool_id) : -1 }))
      .sort((a, b) => (a.at < 0 ? Infinity : a.at) - (b.at < 0 ? Infinity : b.at) || a.st.seq - b.st.seq);
    let from = 0;
    const pushBeats = (upTo: number) => {
      if (upTo <= from) return;
      // the turn note belongs under the agent's LAST words in this step, not mid-way
      const state = upTo === beats.length ? detail.turn_states[key] : "done";
      out.push({ kind: "beats", key: from === 0 ? `beats:${key}` : `beats:${key}:${from}`, beats: beats.slice(from, upTo), state });
      from = upTo;
    };
    for (const { st, at } of placed) {
      pushBeats(at >= 0 ? at + 1 : beats.length);
      out.push({ kind: "steer", key: `steer:${st.seq}`, steer: st });
    }
    pushBeats(beats.length);

    for (const r of detail.log_rows) {
      if (r.node !== row.node || r.visit !== row.visit) continue;
      if (r.type === "attention-raised") out.push({ kind: "asked", key: `ask:${r.seq}`, reason: r.summary });
      else if (r.type === "attention-resolved") out.push({ kind: "answered", key: `ans:${r.seq}`, text: r.summary });
      else if (r.type === "base-restacked") out.push({ kind: "restacked", key: `restack:${r.seq}`, text: r.summary });
    }

    const wrote = detail.context
      .filter((c) => c.writes.some((w) => w.node === row.node && w.visit === row.visit))
      .map((c) => c.key);
    if (wrote.length) out.push({ kind: "wrote", key: `wrote:${key}`, keys: wrote });
    // HOW-52: what the harness saw of the change, drawn as the step that captured it closes
    const ev = detail.evidence.find((e) => e.node === row.node && e.visit === row.visit);
    if (ev) out.push({ kind: "evidence", key: `evidence:${key}`, entry: ev });
  }
  return out;
}

/**
 * HOW-159 — stage dividers (DESIGN.md The window: "a small mark and the stage's word on a
 * hairline, where the run entered that stage. The ask card sits under its stage").
 *
 * A divider goes before a step whose stage (`stageOf`, web/stages.ts — the server's own table,
 * the one the run's summary and the well are derived through) differs from the step drawn
 * before it, and always before the first step on screen, so a windowed transcript ("Load
 * earlier") still opens under a stage. A run that loops back — review to build and round again
 * — gets a divider each time: it is where the run ENTERED the stage, not a table of contents.
 *
 * `askingAt` is the step the standing, RINGING ask is parked on: the last divider is amber only
 * when that step is under it. Amber is "waiting on you" and nothing else, so a run that is
 * merely running has no amber divider at all.
 *
 * Separate from `conversation()` on purpose: that fold is the run's own order of events, and a
 * divider is a reading aid laid over it. Pure and exported, so it is pinned without a DOM.
 */
export function withStages(messages: readonly ChatMessage[], askingAt: string | null = null): ChatMessage[] {
  const out: ChatMessage[] = [];
  let current: Stage | null = null;
  let last = -1;
  let lastHolds = new Set<string>();
  for (const m of messages) {
    if (m.kind === "step") {
      const stage = stageOf(m.node);
      if (stage !== current) {
        current = stage;
        last = out.length;
        lastHolds = new Set();
        out.push({ kind: "stage", key: `stage:${m.node}@${m.visit}`, stage, asking: false });
      }
      lastHolds.add(`${m.node}@${m.visit}`);
    }
    out.push(m);
  }
  const divider = out[last];
  if (askingAt !== null && divider !== undefined && divider.kind === "stage" && lastHolds.has(askingAt)) out[last] = { ...divider, asking: true };
  return out;
}

/**
 * Tabbing INTO the transcript is reading it (HOW-68, the audit's "focus goes off-screen; the
 * scroller does not always follow"). The browser scrolls a focused control into view, but the
 * scroller only counts wheel, touch and the scroll keys as the reader taking over — so while it
 * was following the live edge, the next content resize pinned it back to the bottom and the
 * focused control was thousands of pixels off screen. A keyboard focus landing inside the
 * viewport is told to the primitive in the one vocabulary it has: a wheel event with no travel.
 * Pointer focus is left alone, so clicking a tool row at the live edge does not stop following.
 */
function holdForKeyboardFocus(e: React.FocusEvent<HTMLDivElement>) {
  if (e.target === e.currentTarget || typeof WheelEvent === "undefined") return;
  let keyboard = false;
  try { keyboard = e.target.matches(":focus-visible"); } catch { /* an engine without the selector: leave the scroller be */ }
  if (!keyboard) return;
  e.currentTarget.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 0 }));
  // rows off screen are `content-visibility: auto` at an ESTIMATED height: the browser scrolls
  // to where the control was guessed to be, the rows above it then render at their real size,
  // and it is off screen again. Once they have, bring it back — `nearest` moves nothing if it
  // is already in view.
  // Twice, because which rows are "near the viewport" is decided at the END of a frame and
  // applied in the next: two frames on is the earliest the real heights can be read, and a
  // tall row (a finished run's acceptance card) can take one more.
  const target = e.target;
  const settle = () => { if (target.isConnected && target === document.activeElement) target.scrollIntoView({ block: "nearest" }); };
  requestAnimationFrame(() => requestAnimationFrame(settle));
  setTimeout(settle, 160);
}

/** one transcript row. Split out so the scroller's item wrapper stays one line per message. */
function Row({ m, onPickStep, lastActivityAt, runId, parked, died, runDead, standing }: { m: ChatMessage; onPickStep: (key: string) => void; lastActivityAt: string | null; runId: string; parked: boolean; died: boolean; /** the run's runner is dead: the header and its notice say so, once (D26) */ runDead: boolean; /** these are the words of the step whose park is still standing: its failure is the card's to say */ standing: boolean }) {
  switch (m.kind) {
    case "stage":
      return (
        <div className="chat-stage" data-stage={m.stage} data-asking={m.asking || undefined} role="separator" aria-label={m.asking ? `${STAGE_WORD[m.stage]}, waiting on you` : STAGE_WORD[m.stage]}>
          <span className="chat-stage-mark" aria-hidden />
          <span>{STAGE_WORD[m.stage]}</span>
        </div>
      );
    case "step":
      return (
        // HOW-68: a step is a section break — a hairline, then its id (mono: you paste it, and
        // it is the way into the step on the Steps pane), how it went, and what it was given
        <div className="cv-step" data-status={m.status}>
          <Button
            variant="ghost"
            size="inline"
            className="cv-step-key"
            aria-label={`open ${m.node}@${m.visit} in Build`}
            onClick={() => onPickStep(`${m.node}@${m.visit}`)}
          >
            {m.node}
          </Button>
          <span className="cv-step-state">
            {parked ? "parked" : m.status === "running" ? (died ? "interrupted" : "running") : m.status === "failed" ? `failed${m.duration_ms !== null ? ` · ${fmtDur(m.duration_ms)}` : ""}` : fmtDur(m.duration_ms)}
          </span>
          <span className="chat-eyebrow">
            Step {m.index} · visit {m.visit}
            {m.parallel && <> · at once, in {m.parallel}</>}
            {m.prompt && <> · <span className="m">{m.prompt.id}</span> v{m.prompt.version} · read {m.prompt.read.join(", ") || "nothing"}</>}
          </span>
        </div>
      );
    case "beats":
      return (
        <div className="cv-agent">
          {groupBeats(m.beats).map((b, i) =>
            b.kind === "tools"
              ? <ToolGroup key={i} beats={b.beats} />
              : b.kind === "tool"
                ? <ToolBeat key={i} call={b.part} result={b.result} />
                : b.kind === "thinking"
                  ? <p key={i} className="act-thinking">{b.part.content.trim()}</p>
                  : <AgentProse key={i} text={b.part.content} hideFailure={standing} />,
          )}
          {/* in a dead run the header's status and the one notice already say it died */}
          <TurnNote state={runDead && m.state === "died" ? undefined : m.state} lastActivityAt={lastActivityAt} className="cv-unfinished" />
        </div>
      );
    case "steer":
      return <SteerBubble steer={m.steer} />;
    case "evidence":
      return <EvidenceStrip runId={runId} entry={m.entry} />;
    case "asked":
      return (
        <div className="cv-asked">
          <HelpCircle size={14} aria-hidden />
          <span>{m.reason}</span>
        </div>
      );
    case "answered":
      return (
        <div className="cv-answered">
          <UserRound size={14} aria-hidden />
          <span>{m.text}</span>
        </div>
      );
    case "restacked":
      return (
        <div className="cv-restacked">
          <GitBranch size={14} aria-hidden />
          <span>{m.text}</span>
        </div>
      );
    case "wrote":
      return (
        <div className="cv-wrote">
          <FileOutput size={14} aria-hidden />
          <span>wrote {m.keys.map((k) => <Badge key={k} variant="id">{k}</Badge>)}</span>
        </div>
      );
  }
}

/**
 * HOW-47: the operator's own words to a running agent, drawn where they landed, with the same
 * sending → delivered progression the ask cards use. Every state is read off the LOG (derive.ts
 * `steers`), never assumed from the POST succeeding: "delivered" means the harness echoed it.
 */
export function SteerBubble({ steer }: { steer: RunDetail["steers"][number] }) {
  const state = steer.delivered ? "delivered" : steer.carried ? "carried" : "pending";
  return (
    <div className="cv-steer" data-state={state}>
      <Navigation size={14} aria-hidden />
      <div className="cv-steer-body">
        <span className="cv-steer-label">You steered the agent</span>
        <span className="cv-steer-text">{steer.text}</span>
        <span className="cv-steer-state">
          {state === "delivered"
            ? "delivered — the agent read it after its tool call"
            : state === "carried"
              ? `the turn ended before another tool call — carried into ${steer.carried!.node}@${steer.carried!.visit}'s prompt`
              : "sent — it reaches the agent at its next tool call"}
        </span>
      </div>
    </div>
  );
}

export function RunChat({ runId, detail, ask, onPickStep, onResolved, liveGit = null, earlier = false, onEarlier }: {
  runId: string;
  detail: RunDetail;
  ask: RunDetail["ask"];
  onPickStep: (key: string) => void;
  onResolved: () => void;
  /** HOW-49: the latest live worktree probe pushed over the run's SSE stream */
  liveGit?: LiveGit | null;
  /** the transcript on screen is a tail window; older turns are one press away */
  earlier?: boolean;
  onEarlier?: () => void;
}) {
  const [turns, setTurns] = useState<AskTurn[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  // HOW-47: the composer's mode. Ask stays the default and the ONLY mode unless a turn is live
  // on a harness that can be steered — so the box never silently changes target (HOW-27): the
  // operator has to pick Steer, and the moment the turn ends the box is an Ask box again.
  const [modeChoice, setModeChoice] = useState<"ask" | "steer">("ask");
  const [steerError, setSteerError] = useState<string | null>(null);
  const steerable = steerableTurn(detail);
  const mode = steerable ? modeChoice : "ask";
  // HOW-27: the bulk tool disclosure. `epoch: 0` is "nobody has asked yet", which is what
  // leaves each beat on its own default — closed, or open if its result reads as a failure.
  const [disclosure, setDisclosure] = useState<{ epoch: number; open: boolean }>({ epoch: 0, open: false });
  const composer = useRef<HTMLTextAreaElement>(null);
  const known = new Set(detail.timeline.map((t) => `${t.node}@${t.visit}`));
  // HOW-68: the park that is STILL standing is drawn once, as its card at the foot. Its
  // `attention-raised` row would print the same reason directly above that card.
  const standingKey = ask ? `ask:${ask.seq}` : null;
  // HOW-159: the dividers are laid over the fold; the last is amber only for a run that is waiting on you
  const messages = withStages(
    conversation(detail).filter((m) => m.key !== standingKey),
    ask && detail.summary.status === "needs-input" ? `${ask.node}@${ask.visit}` : null,
  );
  // ...and so is the engine's failure line at the end of that step's turn (activity.tsx
  // splitEngineNotes): the card's "Full message" has the reason verbatim
  const standingBeats = ask ? `beats:${ask.node}@${ask.visit}` : null;
  const suggestions = suggestionsFor(detail, ask);
  const toolCount = useMemo(
    () => messages.reduce((n, m) => n + (m.kind === "beats" ? m.beats.filter((b) => b.kind === "tool").length : 0), 0),
    [messages],
  );
  // the context object is memoised on its VALUES, not rebuilt per render: a new object every
  // render would re-run every ToolBeat's epoch check for nothing
  const disclosureValue = useMemo(() => disclosure, [disclosure]);
  const toggleTools = () => setDisclosure((d) => ({ epoch: d.epoch + 1, open: !d.open }));
  useShortcuts([
    { id: "run.expand-tools", scope: "A run", label: disclosure.open ? "Collapse every tool call" : "Expand every tool call", keys: "e", run: toggleTools, disabled: toolCount === 0 },
    { id: "run.ask-about", scope: "A run", label: "Ask about this run", keys: "/", run: () => composer.current?.focus() },
  ]);

  const sendSteer = async (text: string) => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setSteerError(null);
    const res = await fetch(`/api/runs/${runId}/steer`, {
      // HOW-73: name the turn — with several branches live at once the route needs to know which
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, ...(steerable ? { node: steerable.node } : {}) }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { error?: string } | null;
    if (res?.ok) {
      setQ("");
      onResolved(); // the steer is in the log now; the transcript draws it from there
    } else {
      // a refusal is shown VERBATIM (CLAUDE.md UI conventions) and the text is kept to retry
      setSteerError(body?.error ?? "could not send the steer");
    }
    setBusy(false);
  };

  const send = async (question: string) => {
    if (mode === "steer") return sendSteer(question);
    if (!question.trim() || busy) return;
    setBusy(true);
    setQ("");
    setTurns((t) => [...t, { q: question, a: null }]);
    const res = await fetch(`/api/runs/${runId}/ask`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { answer?: unknown; error?: string; cost_usd?: number } | null;
    setTurns((t) => t.map((turn, i) => (i === t.length - 1
      ? { ...turn, a: res?.ok ? String(body?.answer ?? "") : null, error: res?.ok ? undefined : (body?.error ?? "could not ask"), cost: body?.cost_usd }
      : turn)));
    setBusy(false);
  };

  // HOW-30: everything the reader reads sits in ONE centred column (`.chat-col`) — the
  // transcript and the composer — while the scroller itself still spans the pane, so the
  // scrollbar is at the pane's edge and a wheel anywhere over it scrolls.
  return (
    <div className="chat-panel">
      <ToolDisclosureContext.Provider value={disclosureValue}>
      {/* `last-anchor` opens on the newest step rather than the very bottom, so the step that
          is running is at the top of the view with its own prompt visible — and the peek keeps
          the tail of the previous step on screen, which is the context you need to read it.
          The provider wraps the head too: the Top pin lives there now (HOW-30). */}
      <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor" scrollPreviousItemPeek={64}>
        <div className="chat-head">
          <div className="chat-col chat-head-row">
            <span className="chat-eyebrow">
              {detail.timeline.length} {detail.timeline.length === 1 ? "step" : "steps"} · {toolCount} tool {toolCount === 1 ? "call" : "calls"}
            </span>
            {earlier && (
              <Button variant="ghost" size="sm" onClick={onEarlier}>Load earlier</Button>
            )}
            {/* HOW-30: the Top pin is a toolbar control, not a float. Floated, it sat centred over
                the first line of text it was meant to take you back to. It still appears only
                when there is somewhere to go — the primitive marks it inert otherwise. */}
            <MessageScrollerButton
              direction="start"
              variant="ghost"
              size="sm"
              aria-label="Scroll to start"
              className="chat-top-pin static translate-x-0 start-auto"
            >
              {/* ArrowDown on purpose: the primitive rotates a start pin's icon 180° itself */}
              <ArrowDown aria-hidden />Top
            </MessageScrollerButton>
            {/* ...and so is the live-edge pin (the confirming review). As a pill floated above the
                composer it covered the last visible line of the transcript — the line being read
                when you have scrolled away from the bottom, which is the only time it shows. In
                the toolbar it covers nothing, and like Top it is inert until there is somewhere
                to go. */}
            <MessageScrollerButton
              direction="end"
              variant="ghost"
              size="sm"
              aria-label="Scroll to end"
              className="chat-end-pin static translate-x-0 start-auto"
            >
              <ArrowDown aria-hidden />Latest
            </MessageScrollerButton>
            {/* one control for every tool call in the transcript — a long run is mostly tool work,
                and opening or closing it one beat at a time is not skimming. Absent when the run
                has no tool calls to act on, rather than present and inert. */}
            {toolCount > 0 && (
              <Button
                className="chat-disclosure"
                variant="ghost"
                size="sm"
                aria-pressed={disclosure.epoch > 0 && disclosure.open}
                onClick={toggleTools}
              >
                {disclosure.open ? <ChevronsDownUp /> : <ChevronsUpDown />}
                {disclosure.open ? "Collapse" : "Expand"} {toolCount} tool {toolCount === 1 ? "call" : "calls"}
                <Kbd keys="e" decorative />
              </Button>
            )}
          </div>
          {/* HOW-49: pinned above the transcript while the newest step is live — "where is it
              at?" answered without scrolling a hundred tool calls. Renders nothing otherwise.
              HOW-58: it collapses to one line, so it never has to block the stream it heads. */}
          <div className="chat-col">
            <ProgressPanel detail={detail} liveGit={liveGit} runId={runId} />
            {/* HOW-57: a stacked run says what it is waiting on, in the await step's own words */}
            {detail.waiting && (
              <div className="cv-waiting" role="status">
                <Hourglass size={14} aria-hidden />
                <span>{detail.waiting}</span>
              </div>
            )}
          </div>
        </div>

        <MessageScroller className="flex-1">
          <MessageScrollerViewport
            preserveScrollOnPrepend
            aria-label="the run, as a conversation"
            tabIndex={0}
            className="focus-visible:-outline-offset-2"
            onFocusCapture={holdForKeyboardFocus}
          >
            {/* gap-0: the rows carry their own vertical rhythm in howdah.css, and the
                component's default `gap-8` would double it */}
            <MessageScrollerContent className="chat-log chat-col gap-0">
              {/* HOW-51: a finished run's story LEADS with its contract — the prose underneath is
                  the account, this is the verdict. It is the transcript's first item, never the
                  pane's fixed head: in the head (HOW-59) a long contract pushed the scrolling
                  transcript below the fold and nothing on screen could be scrolled at all. */}
              {detail.summary.outcome !== null && (
                <MessageScrollerItem messageId="acceptance">
                  <AcceptanceCard runId={runId} detail={detail} onChanged={onResolved} />
                </MessageScrollerItem>
              )}
              {messages.length === 0 && turns.length === 0 && (
                <div className="chat-empty">
                  <h2 className="chat-empty-title">Waiting for the first step</h2>
                  <p className="chat-empty-sub">
                    Nothing has happened in this run yet. Each step, what the agent said and did,
                    and anything it asks you will appear here as it happens.
                  </p>
                </div>
              )}
              {messages.map((m) => (
                <MessageScrollerItem key={m.key} messageId={m.key} scrollAnchor={m.kind === "step"}>
                  <Row m={m} onPickStep={onPickStep} lastActivityAt={detail.last_agent_event_at} runId={runId} parked={m.kind === "step" && ask !== null && ask !== undefined && ask.node === m.node && ask.visit === m.visit}
                    // a step still "running" in the timeline whose turn the read model derived as died is not running
                    died={m.kind === "step" && detail.turn_states[`${m.node}@${m.visit}`] === "died"}
                    runDead={detail.summary.status === "harness-dead"}
                    standing={standingBeats !== null && (m.key === standingBeats || m.key.startsWith(`${standingBeats}:`))}
                  />
                </MessageScrollerItem>
              ))}
              {turns.map((t, i) => (
                <MessageScrollerItem key={`turn:${i}`} messageId={`turn:${i}`} scrollAnchor>
                  <div className="chat-q">{t.q}</div>
                  {t.a === null && !t.error && <div className="chat-a pd-note">thinking…</div>}
                  {t.error && <div className="chat-a chat-error">{t.error}</div>}
                  {t.a !== null && (
                    <div className="chat-a">
                      {citeParts(t.a, known).map((part, j) =>
                        part.cite
                          ? <Chip key={j} className="chat-cite" onClick={() => onPickStep(part.text)}>{part.text}</Chip>
                          : <span key={j}>{part.text}</span>)}
                      {t.cost !== undefined && <span className="chat-cost">${t.cost.toFixed(4)}</span>}
                    </div>
                  )}
                </MessageScrollerItem>
              ))}
              {/* HOW-65: a finished draft-graph run ends on its proposal — the card sits where a
                  standing ask would, since Save is the question this run is asking. A refused
                  draft has no card: the park below already quotes every problem. */}
              {detail.summary.graph === DRAFT_GRAPH && detail.summary.status === "done" && (
                <MessageScrollerItem messageId="draft" scrollAnchor>
                  <DraftCard runId={runId} />
                </MessageScrollerItem>
              )}
              {ask && (
                <MessageScrollerItem messageId="needs-input" scrollAnchor>
                  <div className="cv-standing">
                    {/* a run held at an opted-in acceptance gate: the contract card carries the
                        Waive controls, so it stays beside the ask. Everywhere else the ask card
                        lists the unproven rows itself and the full contract is in Plan/Details */}
                    {ask.code === "acceptance-unmet" && detail.acceptance?.waivable && <AcceptanceCard runId={runId} detail={detail} onChanged={onResolved} />}
                    <StandingAsk runId={runId} detail={detail} ask={ask} onResolved={onResolved} />
                  </div>
                </MessageScrollerItem>
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>
        </MessageScroller>
      </MessageScrollerProvider>
      </ToolDisclosureContext.Provider>

      <div className="chat-foot">
        <div className="chat-col">
          {/* HOW-68: the composer is ONE line until it is typed into. The starting questions
              are chips on its top edge, its mode (when a turn can be steered) and its send
              control are on the field's own row, and what the box cannot do is one quiet line. */}
          <div className="chat-input" data-busy={busy ? "true" : "false"} data-mode={mode}>
            {turns.length === 0 && suggestions.length > 0 && (
              <div className="chat-suggestions" role="group" aria-label="suggested questions">
                {suggestions.map((sug) => (
                  <Button key={sug.question} variant="ghost" size="sm" className="chat-suggestion" aria-label={sug.question} onClick={() => send(sug.question)}>
                    <span className="chat-suggestion-title">{sug.title}</span>
                    <span className="chat-suggestion-detail">{sug.detail}</span>
                  </Button>
                ))}
              </div>
            )}
            <div className="chat-input-bar">
              <Textarea
                ref={composer}
                className="chat-input-field"
                rows={1}
                aria-label={mode === "steer" ? "steer the agent" : "ask about this run"}
                placeholder={mode === "steer" ? "Tell the agent something — it reads it at its next tool call…" : "Ask about this run…"}
                value={q}
                disabled={busy}
                onChange={(e) => { setQ(e.target.value); setSteerError(null); }}
                onKeyDown={submitOnEnter(() => send(q), { enabled: !busy })}
              />
              {steerable && (
                <div className="chat-mode" role="group" aria-label="what this box does">
                  <Button variant="ghost" size="sm" className="chat-mode-option" aria-pressed={mode === "ask"} onClick={() => setModeChoice("ask")}>
                    Ask (read-only)
                  </Button>
                  <Button variant="ghost" size="sm" className="chat-mode-option" aria-pressed={mode === "steer"} onClick={() => setModeChoice("steer")}>
                    <Navigation aria-hidden />Steer the agent
                  </Button>
                </div>
              )}
              {!q && <Kbd keys="/" decorative className="chat-key" />}
              <Button size="icon" variant={mode === "steer" ? "default" : "outline"} className="chat-send" data-mode={mode} aria-label={mode === "steer" ? "Steer" : "Ask"} disabled={busy || !q.trim()} onClick={() => send(q)}>
                {mode === "steer" ? <Navigation aria-hidden /> : <ArrowUp aria-hidden />}
              </Button>
            </div>
          </div>
          {steerError && <div className="field-error chat-steer-error" role="alert">{steerError}</div>}
          <div className="chat-hint">
            {mode === "steer"
              ? <span>Delivered to the agent at its next tool call. It does not pause or restart the step.</span>
              : <span>A read-only question about this run. It can't reply to the agent{ask ? " — answer on the card above" : ""}.</span>}
            <span className="chat-hint-keys"><Kbd keys="enter" decorative /> {mode === "steer" ? "steer" : "ask"} · <Kbd keys="shift+enter" decorative /> new line</span>
          </div>
        </div>
      </div>
    </div>
  );
}
