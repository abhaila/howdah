/**
 * HOW-25 — the central pane and the question card. HOW-27 — the same two things after the
 * rebuild onto `message-scroller` and `questionnaire`.
 *
 * HOW-25's complaint was that a question had nowhere to appear: the run parked, the card drew a
 * bare text box, and the question, its options and their descriptions stayed in the log. So the
 * assertions here are mostly about what is ON SCREEN, and about the exact body the card posts —
 * those two are the whole fix from the operator's side, and neither changed in HOW-27.
 *
 * What DID change is the shape of the asking, so the assertions follow it: one question at a
 * time rather than all of them at once, `1`…`9` on the options, Back/Next to move, Answer only
 * on the last question. The navigation helpers below exist because a wizard's assertions have to
 * say which question they are on — and `hidden` is how the primitive says it, which Tailwind's
 * preflight backs with `display: none !important`, so an inactive question is genuinely not on
 * screen even though its text is still in `textContent`. Assertions that care use `activeItem()`
 * or `shown()` rather than reading the whole subtree.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { deriveDetail } from "../derive";
import { FakeLog } from "../slice.fixtures";
import { RunChat, conversation, withStages, type ChatMessage } from "./run/chat";

let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
});

const QUESTIONS = [
  {
    question: "Which approach should I take?",
    header: "Approach",
    multiSelect: false,
    options: [
      { label: "Approach A", description: "Rewrite the renderer." },
      { label: "Approach B", description: "Patch the caller instead." },
    ],
  },
  {
    question: "Which files may I touch?",
    header: "Scope",
    multiSelect: true,
    options: [{ label: "src", description: "the product code" }, { label: "tests" }],
  },
];

/** the same ask with a single question, so Answer is the control on screen from the start */
const ONE_QUESTION = [QUESTIONS[0]];

/** a run that ran one step, said something, called a tool, and is now asking a question */
function askingLog(questions: unknown[] = QUESTIONS): FakeLog {
  const log = new FakeLog();
  log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: { "doc.draft": 1 } });
  log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
  log.add({
    type: "prompt-rendered", node: "do", visit: 1, prompt: "doc.draft", prompt_version: 1,
    rendered_hash: "h1", context_read: { goal: "g" }, harness: "claude", skills: [], output_keys: ["result"], suffix_version: 3,
  });
  log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 0, kind: "text", content: "Let me check the renderer first." });
  log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 1, kind: "tool_call", content: '{"command":"ls web"}', tool_id: "t1", tool_name: "Bash" });
  log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 2, kind: "tool_result", content: "app\npublic", tool_id: "t1" });
  log.add({
    type: "attention-raised", node: "do", visit: 1,
    reason: "Which approach should I take? (+1 more)",
    ask: { kind: "user-question", request_id: "r1", tool_name: "AskUserQuestion", tool_use_id: "t2", questions },
  });
  return log;
}

function render(log: FakeLog, runnerAlive?: boolean): HTMLElement {
  const detail = deriveDetail("r1", log.events, {}, { runnerAlive });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<RunChat runId="r1" detail={detail} ask={detail.ask} onPickStep={() => {}} onResolved={() => {}} />));
  return host;
}

const click = (el: Element) => act(() => { (el as HTMLElement).click(); });

/** an element the operator can actually see: no `hidden` on it or on any ancestor */
const shown = (el: Element) => !el.closest("[hidden]");
const buttonsNamed = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll("button")].filter((b) => b.textContent?.trim() === text && shown(b));
/** the question currently on screen — the primitive marks it `data-active` and hides the rest */
const activeItem = (el: HTMLElement) => el.querySelector("fieldset[data-active]") as HTMLElement;
const optionInputs = (el: HTMLElement) =>
  [...activeItem(el).querySelectorAll("input[type=radio], input[type=checkbox]")] as HTMLInputElement[];
/** the active question's free-text box */
const otherBox = (el: HTMLElement) => activeItem(el).querySelector("input[type=text]") as HTMLInputElement;
/** pick the active question's first option */
const answerActive = (el: HTMLElement) => click(optionInputs(el)[0]!);
/**
 * Advance to the last question. Answering is part of advancing: every item is `required`, so
 * Next refuses an untouched question — which is asserted on its own below.
 */
const toLastQuestion = (el: HTMLElement) => {
  for (let i = 0; i < 10 && buttonsNamed(el, "Next").length > 0; i++) {
    answerActive(el);
    click(buttonsNamed(el, "Next")[0]!);
  }
};
/** type into a controlled input the way the DOM would, then let React see it */
const type = (box: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  // React tracks the value through the element's OWN prototype setter, so an input and a
  // textarea each need theirs
  const proto = box instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => {
    setter.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("the question renders as itself", () => {
  test("the first question, its header, options and descriptions are on screen", () => {
    const el = render(askingLog());
    const shownText = activeItem(el).textContent ?? "";
    expect(shownText).toContain("Which approach should I take?");
    expect(shownText).toContain("Approach");
    expect(shownText).toContain("Approach A");
    expect(shownText).toContain("Rewrite the renderer.");
    expect(shownText).toContain("Approach B");
    expect(shownText).toContain("Patch the caller instead.");
  });

  test("one question at a time, and the next one is a Next away", () => {
    const el = render(askingLog());
    // HOW-27: the second question exists but is hidden — asking all of them at once was the
    // thing that did not read like the CLIs
    expect(el.querySelectorAll("fieldset")).toHaveLength(2);
    expect(el.querySelectorAll("fieldset[data-active]")).toHaveLength(1);
    expect(activeItem(el).querySelector("legend")?.textContent).toBe("Which approach should I take?");
    expect(el.textContent).toContain("Question 1 of 2");

    answerActive(el);
    click(buttonsNamed(el, "Next")[0]!);
    expect(activeItem(el).querySelector("legend")?.textContent).toBe("Which files may I touch?");
    expect(el.textContent).toContain("Question 2 of 2");
    const shownText = activeItem(el).textContent ?? "";
    expect(shownText).toContain("Scope");
    expect(shownText).toContain("the product code");
  });

  test("a required question cannot be walked past, and says why", () => {
    const el = render(askingLog());
    click(buttonsNamed(el, "Next")[0]!); // nothing picked yet
    expect(activeItem(el).querySelector("legend")?.textContent).toBe("Which approach should I take?");
    expect(activeItem(el).querySelector('[role="alert"]')?.textContent).toContain("Choose an answer");
  });

  test("the options are numbered, which is how the CLI is driven", () => {
    const el = render(askingLog());
    expect(optionInputs(el).map((i) => i.getAttribute("aria-keyshortcuts"))).toEqual(["1", "2"]);
  });

  test("single-select draws radios; multi-select draws checkboxes", () => {
    const el = render(askingLog());
    // the asking tool's own `multiSelect` decides the control, and it still does
    expect(optionInputs(el).map((i) => i.type)).toEqual(["radio", "radio"]);
    expect(optionInputs(el).map((i) => i.getAttribute("value"))).toEqual(["Approach A", "Approach B"]);
    answerActive(el);
    click(buttonsNamed(el, "Next")[0]!);
    expect(optionInputs(el).map((i) => i.type)).toEqual(["checkbox", "checkbox"]);
  });

  test("each question carries a free-text box, so \"neither\" is sayable", () => {
    const el = render(askingLog());
    const labels = [...el.querySelectorAll("input[type=text]")].map((i) => i.getAttribute("aria-label"));
    expect(labels).toEqual(["other answer for Approach", "other answer for Scope"]);
    // and the one on screen belongs to the question on screen
    expect(otherBox(el).getAttribute("aria-label")).toBe("other answer for Approach");
  });

  test("the card is the deep-link target a notification lands on", () => {
    expect(render(askingLog()).querySelector("#needs-input")).not.toBeNull();
  });

  test("Answer belongs to the last question; Back only appears after the first", () => {
    const el = render(askingLog());
    expect(buttonsNamed(el, "Answer")).toHaveLength(0); // not on question 1 of 2
    expect(buttonsNamed(el, "Back")).toHaveLength(0);   // nowhere to go back to
    answerActive(el);
    click(buttonsNamed(el, "Next")[0]!);
    expect(buttonsNamed(el, "Answer")).toHaveLength(1);
    expect(buttonsNamed(el, "Next")).toHaveLength(0);
    expect(buttonsNamed(el, "Back")).toHaveLength(1);
  });

  test("nothing is submittable until something is answered", () => {
    const el = render(askingLog(ONE_QUESTION));
    expect((buttonsNamed(el, "Answer")[0] as HTMLButtonElement).disabled).toBe(true);
    answerActive(el);
    expect((buttonsNamed(el, "Answer")[0] as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("answering posts exactly what the park can accept", () => {
  test("a single pick and a multi pick travel as structured answers", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const el = render(askingLog());
    click(optionInputs(el)[1]!);                 // Approach B, on question 1
    click(buttonsNamed(el, "Next")[0]!);
    click(optionInputs(el)[0]!);                 // src
    click(optionInputs(el)[1]!);                 // and tests — multi-select accumulates
    await act(async () => { buttonsNamed(el, "Answer")[0]!.click(); });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("/api/runs/r1/reply");
    expect(sent[0]!.body).toEqual({
      answers: [{ id: "q0", selected: ["Approach B"] }, { id: "q1", selected: ["src", "tests"] }],
    });
  });

  test("a single-select does not accumulate: picking again replaces", async () => {
    const sent: unknown[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const el = render(askingLog(ONE_QUESTION));
    click(optionInputs(el)[0]!);                 // Approach A
    click(optionInputs(el)[1]!);                 // then Approach B — a radio replaces, never adds
    await act(async () => { buttonsNamed(el, "Answer")[0]!.click(); });
    expect(sent[0]).toEqual({ answers: [{ id: "q0", selected: ["Approach B"] }] });
  });

  test("free text rides along as `other` on the question it was typed under", async () => {
    const sent: unknown[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const el = render(askingLog(ONE_QUESTION));
    type(otherBox(el), "neither — read the spec first");
    await act(async () => { buttonsNamed(el, "Answer")[0]!.click(); });
    // it rides as `other`, NOT as a `selected` label — which is the whole reason the card holds
    // its own state instead of reading FormData, where the two are indistinguishable
    expect(sent[0]).toEqual({ answers: [{ id: "q0", selected: [], other: "neither — read the spec first" }] });
  });

  test("a refusal is shown VERBATIM, never collapsed into \"failed\"", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "answers do not match the questions being asked" }), {
        status: 400, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const el = render(askingLog(ONE_QUESTION));
    answerActive(el);
    await act(async () => { buttonsNamed(el, "Answer")[0]!.click(); });
    expect(el.textContent).toContain("answers do not match the questions being asked");
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("HOW-68 sign-off: `A` lands inside the question, where its number keys are heard", () => {
  test("the active question exposes a choice to focus — the selector the run view's `A` uses", () => {
    // The questionnaire hears 1…9 on its own FORM. `A` used to focus the card around it, so
    // "A, then 2" reached the run's tab shortcuts and switched tab instead of picking option 2.
    // run/view.tsx `jumpToAsk` focuses this element; if the primitive stops marking its active
    // item this fails here rather than silently falling back to the card.
    const el = render(askingLog(ONE_QUESTION));
    const choice = el.querySelector<HTMLInputElement>("#needs-input fieldset[data-active] input:not(:disabled)");
    expect(choice).not.toBeNull();
    expect(choice!.closest("form")).not.toBeNull();
    expect(choice!.checked).toBe(false); // focusing it must not answer for the operator
    expect(el.querySelector("#needs-input")!.textContent).toContain("brings you here");
  });
});

describe("a payload the harness malformed falls back rather than crashing", () => {
  test("an unreadable question set draws the ordinary reply card", () => {
    // no `question` text: core/ask.ts refuses it, so ask_questions is null
    const el = render(askingLog([{ header: "Approach", options: [{ label: "A" }] }]));
    expect(el.querySelector("#needs-input")).not.toBeNull();
    // the free-text reply box is still there, so the run is still answerable
    expect(el.querySelector('textarea[aria-label="your reply"]')).not.toBeNull();
  });
});

describe("the run reads as one conversation", () => {
  test("conversation() yields prompt, prose, tool work and the ask in log order", () => {
    const detail = deriveDetail("r1", askingLog().events);
    const msgs = conversation(detail);
    expect(msgs.map((m) => m.kind)).toEqual(["step", "beats", "asked"]);
    const step = msgs[0] as Extract<typeof msgs[number], { kind: "step" }>;
    expect(step.node).toBe("do");
    expect(step.prompt).toEqual({ id: "doc.draft", version: 1, read: ["goal"] });
    const beats = msgs[1] as Extract<typeof msgs[number], { kind: "beats" }>;
    // the prose, then the tool call paired with its own result — one beat, not two
    expect(beats.beats.map((b) => b.kind)).toEqual(["text", "tool"]);
    expect(beats.beats[1]!.result?.content).toBe("app\npublic");
  });

  test("the operator's own answer becomes its own row in the transcript", () => {
    const log = askingLog();
    log.add({ type: "attention-resolved", node: "do", visit: 1, reply: "Approach: Approach B", source: "operator", answers: [{ id: "q0", selected: ["Approach B"] }] });
    const msgs = conversation(deriveDetail("r1", log.events));
    const answered = msgs.find((m) => m.kind === "answered");
    expect(answered).toBeDefined();
    expect((answered as { text: string }).text).toContain("Approach B");
  });

  test("a run parked on a question has not \"died inside this turn\"", () => {
    // the mid-turn ask holds the session open on purpose, so there is no turn-finalized yet.
    // Claiming a death here put the line two rows above the card asking for an answer.
    const msgs = conversation(deriveDetail("r1", askingLog().events, {}, { runnerAlive: true }));
    const beats = msgs.find((m) => m.kind === "beats") as Extract<typeof msgs[number], { kind: "beats" }>;
    expect(beats.state).toBe("waiting");
  });

  /** an un-finalized turn on a run that is NOT parked — nothing is waiting on a human */
  const streamingLog = () => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    log.add({ type: "prompt-rendered", node: "do", visit: 1, prompt: "doc.draft", prompt_version: 1, rendered_hash: "h", context_read: {} });
    log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 0, kind: "text", content: "half a thou" });
    return log;
  };

  test("a turn that really was cut off still says so", () => {
    const msgs = conversation(deriveDetail("r1", streamingLog().events, {}, { runnerAlive: false }));
    const beats = msgs.find((m) => m.kind === "beats") as Extract<typeof msgs[number], { kind: "beats" }>;
    expect(beats.state).toBe("died");
    const el = render(streamingLog(), false);
    // HOW-68 sign-off: the notice is a sentence, so it starts with a capital like every other one
    expect(el.querySelector(".cv-unfinished")!.textContent).toContain("The process died inside this turn");
  });

  test("HOW-46: the turn streaming on a live runner is working, not dead", () => {
    const el = render(streamingLog(), true);
    expect(el.textContent).not.toContain("died inside this turn");
    expect(el.querySelector(".act-live")!.textContent).toContain("working · last activity");
  });

  test("HOW-46: a parked question shows the card and no turn note at all", () => {
    const el = render(askingLog(), true);
    expect(el.textContent).not.toContain("died inside this turn");
    expect(el.querySelector(".act-live")).toBeNull();
  });

  test("what a step published closes it", () => {
    const log = askingLog();
    log.add({ type: "attention-resolved", node: "do", visit: 1, reply: "Approach B", source: "operator" });
    log.add({ type: "node-finished", node: "do", visit: 1, status: "succeeded", writes: { result: "done" } });
    const msgs = conversation(deriveDetail("r1", log.events));
    const wrote = msgs.find((m) => m.kind === "wrote");
    expect((wrote as { keys: string[] }).keys).toEqual(["result"]);
  });

  test("the prose and the tool work are on screen, and the standing ask sits at the foot", () => {
    const el = render(askingLog());
    expect(el.textContent).toContain("Let me check the renderer first.");
    expect(el.textContent).toContain("ls web"); // the tool's one-line summary
    const log = el.querySelector(".chat-log")!;
    expect(log.querySelector(".cv-standing")).not.toBeNull();
    // it is the LAST row in the conversation, which is what "at the foot" means. Compared by
    // messageId rather than by node identity: the content box also carries the scroller's own
    // trailing spacer, and a DOM-vs-DOM `toBe` that fails takes the whole run down when Bun's
    // formatter tries to print two happy-dom trees.
    const rows = [...log.querySelectorAll('[data-slot="message-scroller-item"]')];
    expect(rows.at(-1)!.querySelector(".cv-standing")).not.toBeNull();
  });

  test("every row is its own scroller item, and a step is the anchor a new turn lands on", () => {
    const el = render(askingLog());
    const rows = [...el.querySelectorAll('[data-slot="message-scroller-item"]')];
    // step, beats, and the standing ask. HOW-68: the engine's `attention-raised` row for the
    // park that is STILL standing is not drawn — its card, directly below, is where the ask
    // is said, once (DESIGN.md "the alarm is said once"). A past ask keeps its row.
    // HOW-159: and the stage divider the first step sits under.
    expect(rows).toHaveLength(4);
    // each row is addressable, which is what lets the viewport hold a position across renders.
    // The ask row's id carries its log seq, so it is matched rather than pinned — the seq is an
    // artefact of the fixture, not part of the contract.
    const ids = rows.map((r) => r.getAttribute("data-message-id"));
    expect(ids[0]).toBe("stage:do@1");
    expect(ids[1]).toBe("step:do@1");
    expect(ids[2]).toBe("beats:do@1");
    expect(ids[3]).toBe("needs-input");
    // HOW-27: a step boundary IS the turn boundary, so a step is what the viewport anchors to
    // and the agent's own prose is not — otherwise every chunk would re-anchor the view
    expect(rows.map((r) => r.getAttribute("data-scroll-anchor"))).toEqual([
      "false", "true", "false", "true",
    ]);
  });

  test("a run with nothing in it says so rather than drawing an empty frame", () => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    expect(render(log).textContent).toContain("Nothing has happened in this run yet") // HOW-68: a sentence starts with a capital;
  });
});

describe("moving around a long transcript (HOW-27)", () => {
  test("both pins are present, and each says which way it goes", () => {
    const el = render(askingLog());
    const pins = [...el.querySelectorAll('[data-slot="message-scroller-button"]')];
    expect(pins.map((p) => p.getAttribute("data-direction"))).toEqual(["start", "end"]);
    // a hairline arrow is not a label; each pin carries its own accessible name AND a visible
    // word (HOW-30) — a bare arrow floating over prose read as part of the text
    expect(pins.map((p) => p.getAttribute("aria-label"))).toEqual(["Scroll to start", "Scroll to end"]);
    expect(pins.map((p) => p.textContent?.trim())).toEqual(["Top", "Latest"]);
  });

  test("the Top pin is in the toolbar, not floating over the transcript (HOW-30)", () => {
    const el = render(askingLog());
    const top = el.querySelector('[data-slot="message-scroller-button"][data-direction="start"]')!;
    expect(top.closest(".chat-head")).not.toBeNull();
    expect(top.closest('[data-slot="message-scroller"]')).toBeNull();
  });

  test("a pin is inert while that direction is not scrollable", () => {
    // happy-dom has no layout, so nothing is scrollable and BOTH pins report inactive —
    // which is the assertion worth having: they are not drawn active by default
    const el = render(askingLog());
    const pins = [...el.querySelectorAll('[data-slot="message-scroller-button"]')];
    expect(pins.map((p) => p.getAttribute("data-active"))).toEqual(["false", "false"]);
  });
});

describe("collapsing the tool calls (HOW-27)", () => {
  const bodies = (el: HTMLElement) => [...el.querySelectorAll(".act-tool-body")];
  const toggle = (el: HTMLElement) =>
    [...el.querySelectorAll("button")].find((b) => /tool call/.test(b.textContent ?? ""))!;

  test("the control counts the tool calls it acts on", () => {
    const el = render(askingLog());
    expect(toggle(el).textContent).toContain("Expand 1 tool call");
  });

  test("it opens every tool call, then closes every one again", () => {
    const el = render(askingLog());
    expect(bodies(el)).toHaveLength(0);       // closed by default
    click(toggle(el));
    expect(bodies(el)).toHaveLength(1);
    expect(toggle(el).textContent).toContain("Collapse 1 tool call");
    click(toggle(el));
    expect(bodies(el)).toHaveLength(0);
  });

  test("a single beat can still be toggled on its own after a bulk action", () => {
    // the epoch is what protects this: a beat adopts the bulk value once, then is its own
    // again, so a bulk expand does not nail every beat open for the rest of the session
    const el = render(askingLog());
    click(toggle(el));
    expect(bodies(el)).toHaveLength(1);
    const head = el.querySelector(".act-tool-head") as HTMLElement;
    click(head);
    expect(bodies(el)).toHaveLength(0);
    expect(head.getAttribute("aria-expanded")).toBe("false");
  });

  test("a run with no tool calls gets no control rather than an inert one", () => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 0, kind: "text", content: "just prose" });
    const el = render(log);
    expect([...el.querySelectorAll("button")].filter((b) => /tool call/.test(b.textContent ?? ""))).toHaveLength(0);
  });
});

describe("reading a transcript that is mostly tool work (HOW-30)", () => {
  /** a turn whose prose is separated by runs of tools — the shape of the ticket's screenshot */
  const toolHeavyLog = (results: string[] = ["ok", "ok", "ok"]) => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    let i = 0;
    const chunk = (c: Record<string, unknown>) =>
      log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: i++, ...c } as never);
    chunk({ kind: "text", content: "Checking the PR." });
    results.forEach((r, n) => {
      chunk({ kind: "tool_call", tool_id: `t${n}`, tool_name: n === 1 ? "mcp__claude_ai_Linear__get_issue" : "Bash", content: JSON.stringify({ command: `cmd ${n}` }) });
      // the harness's own verdict (HOW-68): "failed" is its word, not a guess from the text
      chunk({ kind: "tool_result", tool_id: `t${n}`, content: r, is_error: /^error/.test(r) });
    });
    chunk({ kind: "text", content: "All merged." });
    return log;
  };

  test("a run of adjacent tool calls is one line, between the sentences it sits between", () => {
    const el = render(toolHeavyLog());
    const agent = el.querySelector(".cv-agent")!;
    expect(agent.querySelectorAll(".act-group")).toHaveLength(1);
    expect(agent.querySelector(".act-group-head")!.textContent).toContain("Used 3 tools");
    // the group names what ran, by the short label, de-duplicated
    expect(agent.querySelector(".act-group-head")!.textContent).toContain("Bash, Linear · get_issue");
    // closed, its beats are not on screen — the prose is what is
    expect(agent.querySelectorAll(".act-tool")).toHaveLength(0);
    expect(agent.textContent).toContain("Checking the PR.");
    expect(agent.textContent).toContain("All merged.");
  });

  test("opening the group shows each tool as its own beat, still closed", () => {
    const el = render(toolHeavyLog());
    click(el.querySelector(".act-group-head") as HTMLElement);
    expect(el.querySelectorAll(".act-group .act-tool")).toHaveLength(3);
    expect(el.querySelectorAll(".act-tool-body")).toHaveLength(0);
  });

  test("a group with a failure inside opens itself, and so does the failed beat", () => {
    const el = render(toolHeavyLog(["ok", "error: not found", "ok"]));
    const group = el.querySelector(".act-group")!;
    expect(group.getAttribute("data-open")).toBe("open");
    expect(group.querySelector(".act-group-head")!.textContent).toContain("1 failed");
    expect(el.querySelectorAll(".act-tool-body")).toHaveLength(1);
  });

  test("the bulk control opens the groups AND every call inside them", () => {
    const el = render(toolHeavyLog());
    const toggle = [...el.querySelectorAll("button")].find((b) => /tool call/.test(b.textContent ?? ""))!;
    expect(toggle.textContent).toContain("Expand 3 tool calls");
    click(toggle);
    expect(el.querySelector(".act-group")!.getAttribute("data-open")).toBe("open");
    expect(el.querySelectorAll(".act-tool-body")).toHaveLength(3);
    click(toggle);
    expect(el.querySelector(".act-group")!.getAttribute("data-open")).toBe("closed");
  });

  test("the composer has a send control that is off until there is something to send", () => {
    const el = render(askingLog());
    const send = el.querySelector('button[aria-label="Ask"]') as HTMLButtonElement;
    expect(send).not.toBeNull();
    expect(send.disabled).toBe(true);
    type(el.querySelector('textarea[aria-label="ask about this run"]') as HTMLTextAreaElement, "why?");
    expect((el.querySelector('button[aria-label="Ask"]') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("the shape around the transcript (HOW-30)", () => {
  test("a starting question is a card naming what it is about, and sends the full question", async () => {
    let sent = "";
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)).question;
      return new Response(JSON.stringify({ answer: "it is waiting on you" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const el = render(askingLog());
    const card = el.querySelector(".chat-suggestion") as HTMLElement;
    expect(card.querySelector(".chat-suggestion-title")!.textContent).toBe("What is it waiting for?");
    expect(card.querySelector(".chat-suggestion-detail")!.textContent).toBe("do@1");
    await act(async () => { card.click(); });
    expect(sent).toBe("What is it waiting for?");
    // asked once, the cards make way for the conversation they started
    expect(el.querySelector(".chat-suggestion")).toBeNull();
  });

  test("a failed step offers \"Why did it fail?\" about that step", () => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    log.add({ type: "node-finished", node: "do", visit: 1, status: "failed", writes: {} } as never);
    const cards = [...render(log).querySelectorAll(".chat-suggestion")];
    const failed = cards.find((c) => c.textContent?.includes("Why did it fail?"));
    expect(failed?.getAttribute("aria-label")).toBe("Why did do@1 fail?");
  });

  test("a step reads as a labelled heading: where it sits, then its name", () => {
    const el = render(askingLog());
    const step = el.querySelector(".cv-step")!;
    expect(step.querySelector(".chat-eyebrow")!.textContent).toContain("Step 1 · visit 1 · doc.draft v1 · read goal");
    const name = step.querySelector(".cv-step-key")!;
    expect(name.textContent).toBe("do");
    expect(name.getAttribute("aria-label")).toBe("open do@1 in Build");
  });

  test("the toolbar counts the run's steps and tool calls", () => {
    expect(render(askingLog()).querySelector(".chat-head .chat-eyebrow")!.textContent).toBe("1 step · 1 tool call");
  });

  test("a run with nothing in it gets a headline, not a bare line", () => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    const el = render(log);
    expect(el.querySelector(".chat-empty-title")!.textContent).toBe("Waiting for the first step");
  });

  test("Shift+Enter is a new line in the composer, Enter asks", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ answer: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const el = render(askingLog());
    const box = el.querySelector('textarea[aria-label="ask about this run"]') as HTMLTextAreaElement;
    type(box, "first line");
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })); });
    expect(calls).toBe(0);
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(calls).toBe(1);
  });
});

describe("model output stays untrusted input", () => {
  test("a citation-shaped string in an answer is rendered as TEXT, not markup", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ answer: 'see do@1 and <img src=x onerror="alert(1)">' }), {
        status: 200, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const el = render(askingLog());
    // HOW-27: no tab to switch to — the composer is at the foot of the transcript, always
    const input = el.querySelector('textarea[aria-label="ask about this run"]') as HTMLTextAreaElement;
    type(input, "what happened?");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror="alert(1)">');
    // a real step key becomes a chip the operator can click through to
    expect([...el.querySelectorAll(".chat-cite")].map((c) => c.textContent)).toContain("do@1");
  });
});

/**
 * HOW-57 — a stacked run says what it is waiting on (in `runs:await`'s own words), and a
 * restack is part of the story: the transcript shows it where it happened.
 */
describe("a stacked run in the conversation (HOW-57)", () => {
  function stackedLog(waiting: string): FakeLog {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "implement-stacked", inputs: { goal: "g", work: "w", deps: "[]" }, pinned_prompts: {} });
    log.add({ type: "node-started", node: "deps.await", visit: 1, attempt_id: "deps.await#1" });
    log.add({ type: "node-finished", node: "deps.await", visit: 1, status: "succeeded", writes: { "deps.ready": waiting === "", "deps.waiting": waiting } });
    log.add({ type: "edge-taken", from: "deps.await", to: "deps.wait" });
    return log;
  }

  test("while it waits, the head says on what — the dependency, its until, and its state", () => {
    const el = render(stackedLog("waiting on fe-1 · published (parked: needs you)"));
    const line = el.querySelector(".cv-waiting");
    expect(line?.getAttribute("role")).toBe("status");
    expect(line?.textContent).toBe("waiting on fe-1 · published (parked: needs you)");
  });

  test("once its dependencies are ready, the line is gone", () => {
    expect(render(stackedLog("")).querySelector(".cv-waiting")).toBeNull();
    expect(deriveDetail("r1", stackedLog("").events).waiting).toBeNull();
  });

  test("a finished run is not waiting on anything, whatever it last published", () => {
    const log = stackedLog("waiting on be-1 · package (running)");
    log.add({ type: "run-finished", outcome: "aborted" });
    expect(deriveDetail("r1", log.events).waiting).toBeNull();
  });

  test("base-restacked is a row in the transcript, under the step that did it, from → to", () => {
    const log = stackedLog("");
    log.add({ type: "node-started", node: "delivery.restack", visit: 1, attempt_id: "delivery.restack#1" });
    log.add({
      type: "base-restacked", node: "delivery.restack", visit: 1,
      from: { branch: "howdah/p--fe-1", sha: "a".repeat(40) }, to: { branch: "main", sha: "b".repeat(40) }, head: "c".repeat(40),
      pr: "https://github.com/acme/web/pull/2",
    });
    log.add({ type: "node-finished", node: "delivery.restack", visit: 1, status: "succeeded", writes: { "restack.conflict": "" } });
    const detail = deriveDetail("r1", log.events);
    const rows = conversation(detail);
    const at = rows.findIndex((m) => m.kind === "step" && m.node === "delivery.restack");
    expect(rows[at + 1]).toEqual({
      kind: "restacked", key: expect.stringMatching(/^restack:/),
      text: `restacked howdah/p--fe-1 @ ${"a".repeat(12)} → main @ ${"b".repeat(12)} · https://github.com/acme/web/pull/2 retargeted`,
    });
    expect(render(log).querySelector(".cv-restacked")?.textContent).toContain("→ main @ bbbbbbbbbbbb");
  });
});

// HOW-68: the engine closes a failed attempt's turn with `\n[failed: <reason>]` (engine/run.ts),
// which coalesce() merges into the agent's last paragraph. It was drawn as agent prose, directly
// above the ask card that says the same thing.
describe("the engine's failure line is not the agent's prose (HOW-68)", () => {
  const LONG = "the suite is red on CallbackTest and the revision did not touch it; ".repeat(4).trim();
  function failedLog(resolved: boolean): FakeLog {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: { "doc.draft": 1 } });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 0, kind: "text", content: "I ran the suite." });
    log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 9998, kind: "text", content: `\n[failed: ${LONG}]` });
    log.add({ type: "turn-finalized", node: "do", visit: 1, turn: 1 });
    log.add({ type: "node-finished", node: "do", visit: 1, status: "failed", writes: {} });
    log.add({ type: "attention-raised", node: "do", visit: 1, reason: LONG, code: "attempt-failed" });
    if (resolved) {
      log.add({ type: "attention-resolved", node: "do", visit: 1, reply: "try again" });
      log.add({ type: "node-started", node: "do", visit: 2, attempt_id: "do#2" });
      log.add({ type: "chunk", node: "do", visit: 2, turn: 1, index: 0, kind: "text", content: "Second try." });
    }
    return log;
  }

  test("while the park stands, the transcript does not repeat what the card says", () => {
    const el = render(failedLog(false));
    const transcript = [...el.querySelectorAll(".cv-agent")].map((n) => n.textContent).join("\n");
    expect(transcript).toContain("I ran the suite.");
    expect(transcript).not.toContain("CallbackTest");
    expect(el.querySelector(".act-notice")).toBeNull();
    // the reason is still on screen once, verbatim, in the card's Full message
    expect(el.querySelector("#needs-input .ask-message")!.textContent).toBe(LONG);
  });

  test("a past, resolved failure is one quiet notice that opens to the whole reason", () => {
    const el = render(failedLog(true), true);
    const notice = el.querySelector("details.act-notice[data-kind='failure']") as HTMLDetailsElement;
    expect(notice).not.toBeNull();
    expect(notice.open).toBe(false);
    const summary = notice.querySelector("summary")!.textContent!;
    expect(summary.startsWith("Failed: the suite is red")).toBe(true);
    expect(summary.length).toBeLessThan(130);
    expect(notice.querySelector(".act-notice-full")!.textContent).toBe(LONG);
    // and it is not inside the markdown the agent's words are drawn in
    expect(el.querySelector(".act-text")!.textContent).not.toContain("[failed");
  });
});

// HOW-68: a harness permission ask said "Bash needs permission" and showed a bare reply box —
// the command it was asking about was in the ask's payload and nowhere on the card.
describe("a permission ask shows what it is about, and its two answers (HOW-68)", () => {
  function permissionLog(): FakeLog {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: { "doc.draft": 1 } });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    log.add({ type: "chunk", node: "do", visit: 1, turn: 1, index: 0, kind: "text", content: "Restarting needs a command outside the worktree." });
    log.add({
      type: "attention-raised", node: "do", visit: 1, reason: "Bash needs permission",
      ask: { kind: "can_use_tool", request_id: "r1", tool_name: "Bash", input: { command: "kubectl rollout restart deployment/auth-api", description: "Restart auth-api" } },
    });
    return log;
  }
  const posted = () => {
    const bodies: unknown[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return bodies;
  };

  test("the card names the tool, shows the command, and offers Allow and Deny instead of Reply", () => {
    const el = render(permissionLog());
    const card = el.querySelector("#needs-input")!;
    expect(card.querySelector("h3")!.textContent).toBe("The agent is asking to use Bash.");
    expect(card.querySelector(".ask-permission .code-block")!.textContent).toBe("kubectl rollout restart deployment/auth-api");
    expect(card.querySelector(".ask-permission")!.textContent).toContain("Restart auth-api");
    expect(buttonsNamed(el, "Allow Bash")).toHaveLength(1);
    expect(buttonsNamed(el, "Deny")).toHaveLength(1);
    expect(buttonsNamed(el, "Reply")).toHaveLength(0);
  });

  test("Allow posts `allow`; Deny posts the typed reason as a refusal", async () => {
    const bodies = posted();
    let el = render(permissionLog());
    await act(async () => { buttonsNamed(el, "Allow Bash")[0]!.click(); });
    expect(bodies).toEqual([{ text: "allow" }]);

    act(() => root!.unmount());
    host?.remove();
    el = render(permissionLog());
    type(el.querySelector('#needs-input textarea') as HTMLTextAreaElement, "use the staging context");
    await act(async () => { buttonsNamed(el, "Deny")[0]!.click(); });
    expect(bodies[1]).toEqual({ text: "deny: use the staging context" });
  });
});

// ---- HOW-159: stage dividers ---------------------------------------------------------------

describe("stage dividers in the transcript (HOW-159)", () => {
  const step = (node: string, visit = 1): ChatMessage => ({ kind: "step", key: `step:${node}@${visit}`, node, visit, index: 1, prompt: null, status: "succeeded", duration_ms: 1000 });
  const beats = (node: string, visit = 1): ChatMessage => ({ kind: "beats", key: `beats:${node}@${visit}`, beats: [], state: "done" });
  const shape = (ms: ChatMessage[]) => ms.map((m) => (m.kind === "stage" ? `[${m.stage}${m.asking ? "!" : ""}]` : m.kind === "step" ? m.node : m.kind));

  test("a divider where the run entered a stage, none between two steps of one stage, and always one before the first step", () => {
    const out = withStages([
      step("implementation.plan"), beats("implementation.plan"),
      step("implementation.plan_review"),
      step("implementation.implement"), beats("implementation.implement"),
      step("verify.run"),
      step("implementation.local_review"),
      step("delivery.publish"),
    ]);
    expect(shape(out)).toEqual([
      "[plan]", "implementation.plan", "beats", "implementation.plan_review",
      "[build]", "implementation.implement", "beats", "verify.run",
      "[review]", "implementation.local_review",
      "[publish]", "delivery.publish",
    ]);
    // a divider's key is its step's, so it is stable as the transcript grows
    expect(out[0]!.key).toBe("stage:implementation.plan@1");
  });

  test("a run that loops back gets a divider each time it enters the stage", () => {
    const out = withStages([step("implementation.implement"), step("implementation.local_review"), step("implementation.implement", 2), step("implementation.local_review", 2)]);
    expect(shape(out)).toEqual(["[build]", "implementation.implement", "[review]", "implementation.local_review", "[build]", "implementation.implement", "[review]", "implementation.local_review"]);
  });

  test("a step the table does not name (every local graph's) is build, and nothing is added to an empty transcript", () => {
    expect(shape(withStages([step("do"), step("my.own_step")]))).toEqual(["[build]", "do", "my.own_step"]);
    expect(withStages([])).toEqual([]);
  });

  test("amber only on the stage the run is waiting on you in: the LAST divider, when the ask's step is under it", () => {
    const ms = [step("implementation.plan"), step("implementation.implement"), step("implementation.local_review")];
    expect(shape(withStages(ms, "implementation.local_review@1"))).toEqual(["[plan]", "implementation.plan", "[build]", "implementation.implement", "[review!]", "implementation.local_review"]);
    // not asking: no divider is amber
    expect(withStages(ms).some((m) => m.kind === "stage" && m.asking)).toBe(false);
    // an ask on a step that is not under the last divider marks nothing rather than the wrong stage
    expect(withStages(ms, "implementation.plan@1").some((m) => m.kind === "stage" && m.asking)).toBe(false);
  });

  test("drawn: a small mark and the stage's word, a separator, amber when the run asks there; the ask card sits under its stage", () => {
    const el = render(askingLog());
    const dividers = [...el.querySelectorAll(".chat-stage")];
    expect(dividers).toHaveLength(1);
    const d = dividers[0]!;
    expect(d.textContent).toBe("Build");
    expect(d.getAttribute("role")).toBe("separator");
    expect(d.querySelector(".chat-stage-mark")).not.toBeNull();
    expect(d.getAttribute("data-asking")).toBe("true");
    expect(d.getAttribute("aria-label")).toBe("Build, waiting on you");
    // the divider leads its step, and the standing ask's card follows both
    const card = el.querySelector("#needs-input")!;
    expect(d.compareDocumentPosition(el.querySelector(".cv-step")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(d.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("a run that is not asking has no amber divider", () => {
    const log = new FakeLog();
    log.add({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {} });
    log.add({ type: "node-started", node: "do", visit: 1, attempt_id: "do#1" });
    const el = render(log, true);
    expect(el.querySelector(".chat-stage")!.hasAttribute("data-asking")).toBe(false);
  });
});
