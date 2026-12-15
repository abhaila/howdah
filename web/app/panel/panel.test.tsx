/**
 * HOW-148 — the /panel page. What is pinned is the two rules that make it safe to host in a
 * menu bar: it acknowledges an ask only while SHOWN and only once that ask's card is drawn (a
 * panel behind a locked screen must not silence the OS ring), and it speaks to the app in
 * exactly three messages, none of which is sent when there is no app.
 *
 * The card is the viewer's own, rendered through the real deriveDetail — the panel adds no
 * second way to draw an ask.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { deriveDetail, type RunSummary } from "../../derive";
import { FakeLog } from "../../slice.fixtures";
import { GRAPHS } from "../../../graphs/index";
import { ToastProvider } from "@/components/ui/toast";
import { resetShortcutsForTest, pushEscapeLayer } from "@/lib/shortcuts";
import { MAX_ROWS, Panel, fieldRuns, panelRows, replayWindow, runDuration, shortRunId, type PanelRun } from "./main";
import { hasBridge, post, type PanelMessage } from "./bridge";
import { SHOWN_EVENT, decidePanelAck, useShown } from "./shown";
import { describeSwarm } from "../swarm/field";

let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;
const realHasFocus = document.hasFocus;
type Win = { webkit?: unknown };

beforeEach(() => { resetShortcutsForTest(); });
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  document.hasFocus = realHasFocus;
  delete (window as unknown as Win).webkit;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
const tellShown = (shown: boolean) => act(async () => { window.dispatchEvent(new CustomEvent(SHOWN_EVENT, { detail: { shown } })); });
const focusTab = (focused: boolean) => { document.hasFocus = () => focused; };

const summary = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, graph: "implement-ticket", name: null, parent: null, feature: null, goal: "g", status: "running",
  started_at: "2026-12-14T00:00:00.000Z", last_event_at: "2026-12-14T00:00:00.000Z", waiting_since: null,
  needs_input_reason: null, failure: null, paused: false, outcome: null, stage: "build", ending: null, ...over,
});

/** a run parked where a reply would be refused: the card offers "Retry this step" */
function parkedDetail() {
  const log = new FakeLog();
  log.add({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} });
  log.add({ type: "node-started", node: "delivery.probe_pr", visit: 3, attempt_id: "delivery.probe_pr#3" });
  log.add({ type: "node-finished", node: "delivery.probe_pr", visit: 3, status: "failed", writes: {} });
  log.add({ type: "attention-raised", node: "delivery.probe_pr", visit: 3, reason: "executor threw: forge unreachable", code: "executor-threw" });
  return deriveDetail("r1", log.events, {}, { graphs: GRAPHS });
}
const RECORD = "r1:delivery.probe_pr:3";
const inboxItem = { id: RECORD, run: "r1", href: "/run/r1", graph: "implement-ticket", node: "delivery.probe_pr", visit: 3, reason: "forge unreachable", raised_at: "2026-12-14T00:00:00.000Z" };

type Call = { url: string; method: string; body: unknown };
/** the server, as far as the panel reads it */
function serve(over: { runs?: RunSummary[]; inbox?: unknown[]; replay?: () => Response } = {}): Call[] {
  const calls: Call[] = [];
  const runs = over.runs ?? [summary("r1", { status: "needs-input", name: "Fix the forge probe" }), summary("r2")];
  const inbox = over.inbox ?? [inboxItem];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (url === "/api/runs") return json(runs);
    if (url === "/api/attention") return json(inbox);
    if (url === "/api/runs/r1/shell") return json(parkedDetail());
    if (url.startsWith("/api/swarm/replay")) return over.replay ? over.replay() : json({ error: "no replay" }, 400);
    return json({ ok: true });
  }) as unknown as typeof fetch;
  return calls;
}
const acks = (calls: Call[]) => calls.filter((c) => c.url === "/api/attention/ack");

async function render(search = ""): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ToastProvider><Panel search={search} /></ToastProvider>); });
  await flush();
  return host;
}

function bridge(): PanelMessage[] {
  const sent: PanelMessage[] = [];
  (window as unknown as Win).webkit = { messageHandlers: { howdah: { postMessage: (m: PanelMessage) => { sent.push(m); } } } };
  return sent;
}

describe("shown", () => {
  function Probe() {
    const s = useShown();
    return <output data-shown={String(s.shown)} data-visible={String(s.visible)} />;
  }
  const read = (el: HTMLElement) => ({ shown: el.querySelector("output")!.dataset.shown, visible: el.querySelector("output")!.dataset.visible });

  test("howdah:shown toggles the shown state, and is the authority once it has arrived", async () => {
    focusTab(true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<Probe />));
    expect(read(host)).toEqual({ shown: "true", visible: "true" });
    await tellShown(false);
    expect(read(host)).toEqual({ shown: "false", visible: "false" });
    await tellShown(true);
    expect(read(host)).toEqual({ shown: "true", visible: "true" });
    // the app has spoken: the tab losing focus no longer decides anything
    focusTab(false);
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(read(host)).toEqual({ shown: "true", visible: "true" });
    await tellShown(false);
    expect(read(host).shown).toBe("false");
  });

  test("in a browser tab, visibility together with focus stands in: an unfocused tab draws but is not shown", async () => {
    focusTab(false);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<Probe />));
    expect(read(host)).toEqual({ shown: "false", visible: "true" });
    focusTab(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(read(host)).toEqual({ shown: "true", visible: "true" });
  });

  test("a malformed event is not 'shown'", async () => {
    focusTab(true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<Probe />));
    await act(async () => { window.dispatchEvent(new CustomEvent(SHOWN_EVENT, { detail: { shown: "yes" } })); });
    expect(read(host).shown).toBe("false");
  });

  test("decidePanelAck: shown AND drawn AND not yet sent", () => {
    expect(decidePanelAck("a", true, true, new Set())).toEqual(["a"]);
    expect(decidePanelAck("a", true, false, new Set())).toEqual([]);
    expect(decidePanelAck("a", false, true, new Set())).toEqual([]);
    expect(decidePanelAck(null, true, true, new Set())).toEqual([]);
    expect(decidePanelAck("a", true, true, new Set(["a"]))).toEqual([]);
  });
});

describe("acknowledgement", () => {
  test("no acknowledgement while shown is false; exactly one once it is shown and the card is drawn", async () => {
    const calls = serve();
    // the app loads the page hidden and says so; the tab itself would report visible
    focusTab(false);
    const el = await render();
    focusTab(true);
    await tellShown(false);
    await flush();
    // the card is drawn — and nothing was acknowledged
    expect(el.querySelector("#needs-input")).not.toBeNull();
    expect(el.textContent).toContain("Retry this step");
    expect(acks(calls)).toHaveLength(0);

    await tellShown(true);
    await flush();
    expect(acks(calls)).toHaveLength(1);
    expect(acks(calls)[0]).toMatchObject({ method: "POST", body: { ids: [RECORD] } });

    // hidden and shown again: the same record is not acknowledged twice
    await tellShown(false);
    await tellShown(true);
    await flush();
    expect(acks(calls)).toHaveLength(1);
  });

  test("an unfocused browser tab acknowledges nothing", async () => {
    const calls = serve();
    focusTab(false);
    const el = await render();
    expect(el.querySelector("#needs-input")).not.toBeNull();
    expect(acks(calls)).toHaveLength(0);
  });

  test("shown with no card drawn acknowledges nothing — the harness record has no card", async () => {
    const calls = serve({ runs: [summary("r2")], inbox: [{ ...inboxItem, id: "howdah:heartbeat:0", run: "howdah", href: null, reason: "The supervisor stopped." }] });
    focusTab(true);
    const el = await render();
    await tellShown(true);
    await flush();
    expect(el.querySelector("#needs-input")).toBeNull();
    expect(el.textContent).toContain("The supervisor stopped.");
    expect(acks(calls)).toHaveLength(0);
  });

  test("a failed acknowledgement is tried again", async () => {
    const calls = serve();
    const inner = globalThis.fetch;
    let fail = true;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await inner(input, init);
      return String(input) === "/api/attention/ack" && fail ? json({ error: "x" }, 500) : r;
    }) as typeof fetch;
    focusTab(false);
    await render();
    await tellShown(true);
    await flush();
    const failed = acks(calls).length;
    expect(failed).toBeGreaterThanOrEqual(1);
    fail = false;
    await tellShown(false);
    await tellShown(true);
    await flush();
    expect(acks(calls)).toHaveLength(failed + 1);
    // and once it has gone through, it is not sent again
    await tellShown(false);
    await tellShown(true);
    await flush();
    expect(acks(calls)).toHaveLength(failed + 1);
  });
});

describe("the bridge", () => {
  test("without the app nothing is sent, and nothing throws", () => {
    expect(hasBridge()).toBe(false);
    expect(post({ type: "close" })).toBe(false);
    (window as unknown as Win).webkit = { messageHandlers: {} };
    expect(post({ type: "close" })).toBe(false);
    (window as unknown as Win).webkit = { messageHandlers: { howdah: { postMessage: () => { throw new Error("gone"); } } } };
    expect(post({ type: "close" })).toBe(false);
  });

  test("answering sends close", async () => {
    serve();
    const sent = bridge();
    focusTab(true);
    const el = await render();
    const retry = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry this step")!;
    await act(async () => { retry.click(); });
    await flush();
    expect(sent.filter((m) => m.type === "close")).toHaveLength(0);
    // the card's own collapse plays first (420ms), then it reports resolved
    await act(async () => { await new Promise((r) => setTimeout(r, 480)); });
    expect(sent.filter((m) => m.type === "close")).toHaveLength(1);
  });

  test("a run row sends openViewer with its path, and the link is not followed", async () => {
    serve();
    const sent = bridge();
    const el = await render();
    const row = [...el.querySelectorAll<HTMLAnchorElement>("nav a")].find((a) => a.getAttribute("href") === "/run/r2")!;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => { row.dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(true);
    expect(sent).toContainEqual({ type: "openViewer", path: "/run/r2" });
  });

  test("in a browser the same row is an ordinary link to a new tab", async () => {
    serve();
    const el = await render();
    const row = [...el.querySelectorAll<HTMLAnchorElement>("nav a")].find((a) => a.getAttribute("href") === "/run/r2")!;
    expect(row.target).toBe("_blank");
    expect(row.rel).toBe("noopener noreferrer");
    // read what the page decided, then stop happy-dom from following the link itself
    const seen: boolean[] = [];
    const after = (e: Event) => { seen.push(e.defaultPrevented); e.preventDefault(); };
    window.addEventListener("click", after);
    act(() => { row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    window.removeEventListener("click", after);
    expect(seen).toEqual([false]);
  });

  test("Esc sends close — unless a layer is open, which takes the key first", async () => {
    serve();
    const sent = bridge();
    await render();
    const esc = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    const pop = pushEscapeLayer({ kind: "panel", onEscape: () => {} });
    esc();
    expect(sent.filter((m) => m.type === "close")).toHaveLength(0);
    pop();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    esc();
    expect(sent.filter((m) => m.type === "close")).toHaveLength(0);
    dialog.remove();
    esc();
    expect(sent.filter((m) => m.type === "close")).toHaveLength(1);
  });
});

describe("the page", () => {
  test("at most four run rows, then All runs with the count", async () => {
    serve({ runs: Array.from({ length: 9 }, (_, i) => summary(`run-${i}`)), inbox: [] });
    const el = await render();
    const links = [...el.querySelectorAll<HTMLAnchorElement>("nav a")];
    expect(links).toHaveLength(MAX_ROWS + 1);
    expect(links.at(-1)!.getAttribute("href")).toBe("/");
    expect(links.at(-1)!.textContent).toBe("All runs9");
    expect(el.querySelector("canvas")!.getAttribute("aria-label")).toBe("9 runs: 9 in build.");
  });

  test("an empty home is the empty state, with no field", async () => {
    serve({ runs: [], inbox: [] });
    const el = await render();
    expect(el.textContent).toContain("No runs yet");
    expect(el.querySelector("canvas")).toBeNull();
  });

  test("replay: one read of the replay route, no ask, no acknowledgement, the replayed rows", async () => {
    const calls = serve({ replay: () => json({
      since: "2026-12-14T00:00:00.000Z", until: "2026-12-14T00:00:00.000Z",
      runs: [{ id: "old", graph: "g", name: "Yesterday's run", initial: { stage: "review", status: "running", ending: null }, changes: [] }],
    }) });
    focusTab(true);
    const el = await render("?replay=2026-12-14T00:00:00Z&until=2026-12-14T00:00:00Z");
    await tellShown(true);
    await flush();
    expect(calls.map((c) => c.url)).toEqual(["/api/swarm/replay?since=2026-12-14T00%3A00%3A00Z&until=2026-12-14T00%3A00%3A00Z"]);
    expect(el.textContent).toContain("Yesterday's run");
    expect(el.textContent).toContain("Replay at 600x");
    expect(el.querySelector("#needs-input")).toBeNull();
  });

  test("replay: the server's refusal is shown verbatim", async () => {
    serve({ replay: () => json({ error: "since is not a date-time: soon" }, 400) });
    const el = await render("?replay=soon");
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("since is not a date-time: soon");
  });
});

describe("pure parts", () => {
  const r = (id: string, status: PanelRun["status"], last: string | null = null, ending: PanelRun["ending"] = null): PanelRun => ({ id, status, stage: "build", ending, name: null, last_event_at: last });

  test("rows: waiting on you, then failed, then running, then the rest, newest first", () => {
    const rows = panelRows([r("done", "done", "2026-12-14T09:00:00Z"), r("run-old", "running", "2026-12-14T01:00:00Z"), r("fail", "failed-recoverable"), r("run-new", "running", "2026-12-14T02:00:00Z"), r("ask", "needs-input"), r("q", "queued")]);
    expect(rows.map((x) => x.id)).toEqual(["ask", "fail", "run-new", "run-old"]);
  });

  test("the field leaves out a failure nobody touched for a day", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    const runs = [r("fresh", "failed-recoverable", "2026-12-14T11:00:00Z", "failed"), r("stale", "failed-terminal", "2026-12-12T11:00:00Z", "failed"), r("live", "running", "2026-12-01T00:00:00Z")];
    expect(fieldRuns(runs, now).map((x) => x.id)).toEqual(["fresh", "live"]);
  });

  test("replayWindow reads ?replay and ?until", () => {
    expect(replayWindow("")).toBeNull();
    expect(replayWindow("?replay=2026-12-14T00:00:00Z")).toEqual({ since: "2026-12-14T00:00:00Z", until: null });
    expect(replayWindow("?replay=a&until=b")).toEqual({ since: "a", until: "b" });
  });

  test("the field's name says what is on it", () => {
    expect(describeSwarm([])).toBe("No runs in flight.");
    expect(describeSwarm([
      { id: "a", status: "needs-input", stage: "review", ending: null },
      { id: "b", status: "running", stage: "build", ending: null },
      { id: "c", status: "running", stage: "build", ending: null },
      { id: "d", status: "failed-recoverable", stage: "publish", ending: "failed" },
      { id: "e", status: "done", stage: "done", ending: "merged" },
    ])).toBe("4 runs: 1 waiting on you, 2 in build, 1 failed.");
  });
});

describe("run rows: the id and the duration", () => {
  test("a run id loses its graph's name and keeps the stamp, in both id shapes", () => {
    expect(shortRunId("implement-ticket-mxnrsj0l-sscuo")).toBe("mxnrsj0l-sscuo");
    expect(shortRunId("implement-ticket-mxmfc027")).toBe("mxmfc027");
    expect(shortRunId("quick-task")).toBe("quick-task");
    expect(shortRunId("7abc-def")).toBe("7abc-def");
  });

  test("a live run counts to now; an ended one stops at its last event; no start, no duration", () => {
    const start = "2026-12-14T10:00:00.000Z";
    const now = Date.parse("2026-12-14T10:02:05.000Z");
    expect(runDuration({ started_at: start, last_event_at: null, ending: null }, now)).toBe("2:05");
    expect(runDuration({ started_at: start, last_event_at: "2026-12-14T11:01:02.000Z", ending: "merged" }, now)).toBe("1:01:02");
    expect(runDuration({ started_at: null, last_event_at: null, ending: null }, now)).toBeNull();
  });
});
