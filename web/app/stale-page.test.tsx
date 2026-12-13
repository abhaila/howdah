/**
 * HOW-107 — a tab loaded before the current API token existed. HOW-81 made every write carry
 * the token the page read from its `<meta>` at load, so a tab open across a server restart (or
 * a replaced `api-token`) gets the token 401 on every write. The cards used to read any non-OK
 * response as a network failure — "The answer did not reach the runner", with a retry that
 * could never work. These tests render through the real deriveDetail and graph registry, and
 * answer with the server's EXACT 401 body, so what is pinned is the seam between
 * web/server.ts guardRequest and the card.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { deriveDetail } from "../derive";
import { FakeLog } from "../slice.fixtures";
import { GRAPHS } from "../../graphs/index";
import { StandingAsk } from "./run/ask";
import { page } from "./lib/net";
import { API_TOKEN_HEADER } from "../api-token";
import type { ParkCode } from "../../log/events";
import { ToastProvider } from "@/components/ui/toast";

let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;
const realReload = page.reload;
let reloads = 0;
beforeEach(() => {
  reloads = 0;
  page.reload = () => { reloads++; };
  sessionStorage.clear();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  page.reload = realReload;
  sessionStorage.clear();
});

/** web/server.ts guardRequest's 401, word for word */
const TOKEN_401 = () => new Response(
  JSON.stringify({ error: `a write must carry the ${API_TOKEN_HEADER} header — the token is in $HOWDAH_HOME/api-token` }),
  { status: 401, headers: { "content-type": "application/json" } },
);
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** a quick-task run whose agent step failed and parked — the reply route accepts a reply, so AskCard draws */
function failedAgent(visit = 1): FakeLog {
  const log = new FakeLog();
  log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
  log.add({ type: "node-started", node: "quick-task.work", visit, attempt_id: `quick-task.work#${visit}` });
  log.add({ type: "node-finished", node: "quick-task.work", visit, status: "failed", writes: {} });
  log.add({ type: "attention-raised", node: "quick-task.work", visit, reason: "attempt failed", code: "attempt-failed" as ParkCode });
  return log;
}

/** the same run, parked on a one-question AskUserQuestion — the question card draws */
function asking(): FakeLog {
  const log = new FakeLog();
  log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
  log.add({ type: "node-started", node: "quick-task.work", visit: 1, attempt_id: "quick-task.work#1" });
  log.add({
    type: "attention-raised", node: "quick-task.work", visit: 1, reason: "Which approach should I take?",
    ask: {
      kind: "user-question", request_id: "r1", tool_name: "AskUserQuestion", tool_use_id: "t2",
      questions: [{ question: "Which approach should I take?", header: "Approach", multiSelect: false, options: [{ label: "Approach A" }, { label: "Approach B" }] }],
    },
  });
  return log;
}

/** a command node parked on an unreachable forge — NoReplyCard with Retry this step */
function commandPark(): FakeLog {
  const log = new FakeLog();
  log.add({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} });
  log.add({ type: "node-started", node: "delivery.probe_pr", visit: 3, attempt_id: "delivery.probe_pr#3" });
  log.add({ type: "node-finished", node: "delivery.probe_pr", visit: 3, status: "failed", writes: {} });
  log.add({ type: "attention-raised", node: "delivery.probe_pr", visit: 3, reason: "executor threw: forge unreachable", code: "executor-threw" });
  return log;
}

function render(log: FakeLog): HTMLElement {
  const detail = deriveDetail("r1", log.events, {}, { graphs: GRAPHS });
  if (!host) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(<ToastProvider><StandingAsk runId="r1" detail={detail} ask={detail.ask!} onResolved={() => {}} /></ToastProvider>));
  return host;
}
/** a reload: the card goes away and the same page draws it again from scratch */
function remount(log: FakeLog): HTMLElement {
  act(() => root!.render(<ToastProvider><div /></ToastProvider>));
  return render(log);
}

function mockFetch(respond: () => Response | Promise<Response>): void {
  globalThis.fetch = mock(async () => respond()) as unknown as typeof fetch;
}
const card = (el: HTMLElement) => el.querySelector("#needs-input")!.textContent ?? "";
const buttons = (el: HTMLElement) => [...el.querySelectorAll("#needs-input button")].map((b) => b.textContent?.trim());
const button = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const click = (el: HTMLElement) => act(async () => { el.click(); });
const replyBox = (el: HTMLElement) => el.querySelector('[aria-label="your reply"]') as HTMLTextAreaElement;
const type = (box: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = box instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("a write that gets the token 401 says the page is stale (HOW-107)", () => {
  test("the reply card: the reload message and a Reload button, never 'did not reach' or retry", async () => {
    mockFetch(TOKEN_401);
    const el = render(failedAgent());
    type(replyBox(el), "try the other branch");
    await click(button(el, "Reply"));
    expect(card(el)).toContain("This page is out of date. Reload to continue.");
    expect(card(el)).toContain("Your reply was not sent.");
    expect(buttons(el)).toContain("Reload");
    expect(card(el)).not.toContain("did not reach");
    expect(buttons(el)).not.toContain("retry");
    await click(button(el, "Reload"));
    expect(reloads).toBe(1);
  });

  test("the typed reply survives the reload, on the same park only", async () => {
    mockFetch(TOKEN_401);
    let el = render(failedAgent());
    type(replyBox(el), "try the other branch");
    await click(button(el, "Reply"));
    await click(button(el, "Reload"));
    el = remount(failedAgent());
    expect(replyBox(el).value).toBe("try the other branch");
    // taken once: the next mount starts empty
    el = remount(failedAgent());
    expect(replyBox(el).value).toBe("");
  });

  test("a draft for one park never lands on another", async () => {
    mockFetch(TOKEN_401);
    let el = render(failedAgent(1));
    type(replyBox(el), "for visit one");
    await click(button(el, "Reply"));
    await click(button(el, "Reload"));
    el = remount(failedAgent(2));
    expect(replyBox(el).value).toBe("");
  });

  test("the question card: the reload message, and the picked answer survives the reload", async () => {
    mockFetch(TOKEN_401);
    let el = render(asking());
    const radio = el.querySelector("fieldset[data-active] input[type=radio]") as HTMLInputElement;
    await click(radio);
    await click(button(el, "Answer"));
    expect(card(el)).toContain("This page is out of date. Reload to continue.");
    expect(card(el)).toContain("Your answer was not sent.");
    expect(card(el)).not.toContain("did not reach");
    expect(buttons(el)).not.toContain("retry");
    await click(button(el, "Reload"));
    expect(reloads).toBe(1);
    el = remount(asking());
    expect((el.querySelector("fieldset[data-active] input[type=radio]") as HTMLInputElement).checked).toBe(true);
  });

  test("the no-reply card's Retry this step", async () => {
    mockFetch(TOKEN_401);
    const el = render(commandPark());
    await click(button(el, "Retry this step"));
    expect(card(el)).toContain("This page is out of date. Reload to continue.");
    expect(card(el)).not.toContain("did not reach");
    expect(card(el)).not.toContain("x-howdah-token");
    expect(buttons(el)).toContain("Reload");
  });
});

describe("'did not reach the runner' is kept for a request that never arrived", () => {
  test("a rejected fetch still says it did not reach, offers retry, and no Reload", async () => {
    mockFetch(() => { throw new TypeError("Failed to fetch"); });
    const el = render(failedAgent());
    await click(button(el, "Reply"));
    expect(card(el)).toContain("The reply did not reach the runner.");
    expect(buttons(el)).toContain("retry");
    expect(buttons(el)).not.toContain("Reload");
  });

  test("the question card too", async () => {
    mockFetch(() => { throw new TypeError("Failed to fetch"); });
    const el = render(asking());
    await click(el.querySelector("fieldset[data-active] input[type=radio]") as HTMLInputElement);
    await click(button(el, "Answer"));
    expect(card(el)).toContain("The answer did not reach the runner.");
    expect(buttons(el)).toContain("retry");
  });
});

describe("any other non-OK response is the server's own words, never 'did not reach'", () => {
  test("a 404 shows the server's error", async () => {
    mockFetch(() => json({ error: "graph not registered: quick-task" }, 404));
    const el = render(failedAgent());
    await click(button(el, "Reply"));
    expect(card(el)).toContain("The server refused the reply: graph not registered: quick-task");
    expect(card(el)).not.toContain("did not reach");
    expect(buttons(el)).not.toContain("Reload");
  });

  test("a bare 500 says the server refused, with its status", async () => {
    mockFetch(() => new Response("", { status: 500 }));
    const el = render(failedAgent());
    await click(button(el, "Reply"));
    expect(card(el)).toContain("The server refused the reply (500).");
    expect(card(el)).not.toContain("did not reach");
  });

  test("a 409 is still shown verbatim", async () => {
    mockFetch(() => json({ error: "reply refused: use `approve`" }, 409));
    const el = render(failedAgent());
    await click(button(el, "Reply"));
    expect(el.querySelector(".ask-refusal")?.textContent).toBe("reply refused: use `approve`");
  });

  test("the question card's 500 shows the server's words", async () => {
    mockFetch(() => new Response("upstream exploded", { status: 500 }));
    const el = render(asking());
    await click(el.querySelector("fieldset[data-active] input[type=radio]") as HTMLInputElement);
    await click(button(el, "Answer"));
    expect(card(el)).toContain("The server refused the answer: upstream exploded");
    expect(card(el)).not.toContain("did not reach");
  });
});
