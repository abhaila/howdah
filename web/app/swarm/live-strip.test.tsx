/**
 * HOW-159 — the live strip (DESIGN.md The window): the swarm in one row on `--night`, in the
 * header of every screen but Runs, saying how many run and how many ask, opening Runs, and
 * switched off in Settings.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { RunBoardRow } from "../../board";
import { LiveStrip, LiveStripProvider, LiveStripView, liveStripEnabled, setLiveStripEnabled, stripCounts, stripWords } from "./live-strip";
import type { PanelRun } from "./runs";

let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;

class StubEventSource {
  static urls: string[] = [];
  onmessage: ((e: unknown) => void) | null = null;
  constructor(readonly url: string) { StubEventSource.urls.push(url); }
  addEventListener() {}
  close() {}
}

const run = (id: string, status: PanelRun["status"], ending: PanelRun["ending"] = null): PanelRun =>
  ({ id, status, ending, stage: "build", name: id, last_event_at: new Date().toISOString() });

let fetched: string[] = [];
function serve(runs: PanelRun[]) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    fetched.push(url);
    return new Response(JSON.stringify(url === "/api/runs" ? runs : []), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  return host;
}
const strip = (el: HTMLElement) => el.querySelector('[data-slot="live-strip"]') as HTMLAnchorElement | null;

beforeEach(() => {
  fetched = [];
  StubEventSource.urls = [];
  (globalThis as { EventSource?: unknown }).EventSource = StubEventSource;
  setLiveStripEnabled(true);
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  setLiveStripEnabled(true);
});

describe("what the strip says", () => {
  test("running and asking are counted apart, over live runs only", () => {
    const runs = [run("a", "running"), run("b", "waiting"), run("c", "needs-input"), run("d", "done", "merged"), run("e", "failed-terminal", "failed")];
    expect(stripCounts(runs)).toEqual({ running: 2, asking: 1 });
    expect(stripWords({ running: 2, asking: 1 })).toBe("2 running, 1 asking");
  });
  test("nothing asking is not said at all", () => {
    expect(stripCounts([run("a", "running")])).toEqual({ running: 1, asking: 0 });
    expect(stripWords({ running: 1, asking: 0 })).toBe("1 running");
  });
});

describe("the strip", () => {
  test("it is a link to Runs on --night, always night, with the counts as text and the field as one image", async () => {
    const el = await mount(<LiveStripView runs={[run("a", "running"), run("b", "running"), run("c", "needs-input")]} />);
    const a = strip(el)!;
    expect(a.tagName).toBe("A");
    expect(a.getAttribute("href")).toBe("/");
    expect(a.getAttribute("aria-label")).toBe("2 running, 1 asking. Open Runs");
    expect(a.className).toContain("bg-night");
    expect(a.className).toContain("[color-scheme:dark]");
    expect(a.querySelector('[data-slot="live-strip-words"]')!.textContent).toBe("2 running·1 asking");
    // amber is only the asking count
    const asking = a.querySelector('[data-slot="live-strip-asking"]')!;
    expect(asking.textContent).toBe("1 asking");
    expect(asking.className).toContain("--attention");
    expect(a.outerHTML.split("--attention").length - 1).toBe(1);
    // the swarm is the field's strip variant: one canvas with a sentence for a name, no stage names
    const field = a.querySelector('[data-slot="swarm-field"]')!;
    expect(field.getAttribute("data-variant")).toBe("strip");
    expect(field.querySelector("canvas")!.getAttribute("aria-label")).toContain("3 runs");
    expect(field.textContent).toBe("");
  });

  test("no asking run: no amber anywhere in it", async () => {
    const el = await mount(<LiveStripView runs={[run("a", "running")]} />);
    expect(strip(el)!.querySelector('[data-slot="live-strip-words"]')!.textContent).toBe("1 running");
    expect(strip(el)!.outerHTML).not.toContain("attention");
  });

  test("nothing live: it renders nothing, not an empty box", async () => {
    const el = await mount(<LiveStripView runs={[run("d", "done", "merged")]} />);
    expect(el.innerHTML).toBe("");
  });

  test("with no provider (the /panel page, a bare component) it renders nothing and fetches nothing", async () => {
    serve([run("a", "running")]);
    const el = await mount(<LiveStrip />);
    expect(el.innerHTML).toBe("");
    expect(fetched).toEqual([]);
  });
});

describe("the provider", () => {
  test("it loads the board once for every header, and follows the board's one stream", async () => {
    serve([run("a", "running"), run("c", "needs-input")]);
    const el = await mount(<LiveStripProvider active><LiveStrip /><LiveStrip /></LiveStripProvider>);
    expect(el.querySelectorAll('[data-slot="live-strip"]')).toHaveLength(2);
    expect(fetched).toEqual(["/api/runs"]);
    expect(StubEventSource.urls).toEqual(["/api/board/events"]);
  });

  test("on Runs (not active) nothing is fetched and nothing is drawn: Runs has the well", async () => {
    serve([run("a", "running")]);
    const el = await mount(<LiveStripProvider active={false}><LiveStrip /></LiveStripProvider>);
    expect(strip(el)).toBeNull();
    expect(fetched).toEqual([]);
    expect(StubEventSource.urls).toEqual([]);
  });

  test("switched off in Settings: nothing is fetched or drawn, at once, and it is remembered", async () => {
    serve([run("a", "running")]);
    const el = await mount(<LiveStripProvider active><LiveStrip /></LiveStripProvider>);
    expect(strip(el)).not.toBeNull();
    act(() => setLiveStripEnabled(false));
    expect(strip(el)).toBeNull();
    expect(liveStripEnabled()).toBe(false);
    expect(localStorage.getItem("howdah.strip")).toBe("0");
    const before = fetched.length;
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(fetched.length).toBe(before);
    act(() => setLiveStripEnabled(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(strip(el)).not.toBeNull();
    expect(localStorage.getItem("howdah.strip")).toBe("1");
  });
});
