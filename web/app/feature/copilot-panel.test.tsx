/**
 * HOW-124: the co-pilot's Picture section (feature-copilot.md CP-3). Counts per kind, a zero row
 * is not a control, the question kinds are inert "not asked yet" rows, the list is one tab stop
 * moved with Up/Down, and nothing on it wears the attention colour.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PICTURE_KINDS, type PictureGap, type PictureKind, type Scene } from "../../../core/feature";
import { CopilotPanel } from "./copilot-panel";

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
});

const scene: Scene = { elements: [{ id: "a", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }] };
const gap = (kind: PictureKind, id: string): PictureGap => ({ kind, element_ids: [id], message: `${kind} ${id}` });
const gaps = [gap("arrow-loose-end", "a1"), gap("arrow-loose-end", "a2"), gap("arrow-no-label", "a1"), gap("text-floating", "t1")];

function render(props: Partial<React.ComponentProps<typeof CopilotPanel>> = {}) {
  const picks: Array<PictureKind | null> = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const draw = (selected: PictureKind | null) => act(() => root!.render(<CopilotPanel gaps={gaps} scene={scene} selected={selected} onSelect={(k) => { picks.push(k); }} {...props} />));
  draw(props.selected ?? null);
  return { el: host, picks, draw };
}

describe("CopilotPanel (HOW-124)", () => {
  test("every structural kind is listed with its count; a zero row is text, not a control", () => {
    const { el } = render();
    const rows = [...el.querySelectorAll('[data-slot="copilot-list"] li')];
    expect(rows).toHaveLength(PICTURE_KINDS.length);
    expect(rows.map((r) => r.textContent)).toEqual(PICTURE_KINDS.map((k) => `${k.label}${gaps.filter((g) => g.kind === k.kind).length}`));
    const buttons = [...el.querySelectorAll<HTMLButtonElement>('[data-slot="copilot-list"] button')];
    expect(buttons.map((b) => b.dataset.kind)).toEqual(["arrow-loose-end", "arrow-no-label", "text-floating"]);
    expect(el.querySelector('[data-kind-zero="box-unconnected"] button')).toBeNull();
  });

  test("the question kinds say 'not asked yet' and do nothing", () => {
    const { el } = render();
    const q = el.querySelector('[data-slot="copilot-questions"]')!;
    const items = [...q.querySelectorAll("li")];
    expect(items).toHaveLength(4);
    for (const li of items) expect(li.textContent).toContain("not asked yet");
    expect(q.querySelector("button, a, input, [tabindex]")).toBeNull();
  });

  test("one tab stop: Up/Down move it, Enter selects, pressing again clears", async () => {
    const { el, picks, draw } = render();
    const stops = () => [...el.querySelectorAll<HTMLElement>('[data-slot="copilot-list"] [tabindex="0"]')].map((b) => b.dataset.kind);
    expect(stops()).toEqual(["arrow-loose-end"]);
    const list = el.querySelector<HTMLElement>('[data-slot="copilot-list"]')!;
    act(() => el.querySelector<HTMLElement>('[data-kind="arrow-loose-end"]')!.focus());
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement?.getAttribute("data-kind")).toBe("arrow-no-label");
    expect(stops()).toEqual(["arrow-no-label"]);
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement?.getAttribute("data-kind")).toBe("text-floating"); // stops at the end
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(document.activeElement?.getAttribute("data-kind")).toBe("arrow-no-label");
    // a button's Enter and Space are its click
    await act(async () => { (document.activeElement as HTMLElement).click(); });
    expect(picks).toEqual(["arrow-no-label"]);
    draw("arrow-no-label");
    expect(el.querySelector('[data-kind="arrow-no-label"]')!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { el.querySelector<HTMLElement>('[data-kind="arrow-no-label"]')!.click(); });
    expect(picks).toEqual(["arrow-no-label", null]);
  });

  test("empty, clean and loading say so in words", () => {
    let r = render({ scene: { elements: [] }, gaps: [] });
    expect(r.el.querySelector('[data-slot="copilot-empty"]')!.textContent).toBe("Nothing drawn yet. Gaps in the picture show here as you draw.");
    expect(r.el.querySelector('[data-slot="copilot-list"]')).toBeNull();
    act(() => root!.unmount()); host!.remove(); root = null;
    r = render({ gaps: [] });
    expect(r.el.querySelector('[data-slot="copilot-clean"]')!.textContent).toBe("No gaps in the picture.");
    expect(r.el.querySelectorAll('[data-slot="copilot-list"] button')).toHaveLength(0);
    act(() => root!.unmount()); host!.remove(); root = null;
    r = render({ scene: null });
    expect(r.el.querySelector('[data-slot="copilot-loading"]')!.getAttribute("aria-busy")).toBe("true");
  });

  test("informational: no attention colour anywhere on it", () => {
    const { el } = render({ selected: "arrow-loose-end" });
    expect(el.innerHTML).not.toMatch(/attention|amber|warn/i);
  });
});

describe("Your understanding (HOW-130)", () => {
  const rows = [
    { slug: "billing", name: "Billing", element_id: "e-1", level: 2, quote: "retries the charge three times, then emails the customer and the finance team so nobody is surprised" },
    { slug: "email", name: "Email", element_id: "e-2", level: 0, quote: null },
    { slug: "slack", name: "Slack", element_id: "e-3", level: 5, quote: "pages on-call" },
  ];

  test("one row per box: its name, a 5-step bar, n/5 and the quote in full — or 'Not explained yet'", () => {
    const { el } = render({ understanding: rows });
    const section = el.querySelector('[data-slot="copilot-understanding"]')!;
    expect(section.querySelector("h3")!.textContent).toBe("Your understanding");
    expect(section.textContent).toContain("Earned by explaining in your own words.");
    const items = [...section.querySelectorAll<HTMLElement>('[data-slot="copilot-understanding-row"]')];
    expect(items.map((i) => i.dataset.level)).toEqual(["2", "0", "5"]);
    expect(items[0]!.textContent).toContain("Billing");
    expect(items[0]!.textContent).toContain("2/5");
    expect(items[0]!.querySelector('[data-slot="copilot-understanding-quote"]')!.textContent).toBe(`“${rows[0]!.quote}”`); // whole, never cut
    expect(items[0]!.querySelectorAll('[data-slot="copilot-level-bar"] > span')).toHaveLength(5);
    expect(items[0]!.querySelectorAll('[data-slot="copilot-level-bar"] [data-on]')).toHaveLength(2);
    expect(items[1]!.textContent).toContain("0/5");
    expect(items[1]!.textContent).toContain("Not explained yet");
    expect(items[2]!.querySelectorAll('[data-slot="copilot-level-bar"] [data-on]')).toHaveLength(5);
    // it sits between Questions and Earlier questions
    const order = [...el.querySelectorAll("[data-slot]")].map((n) => n.getAttribute("data-slot")).filter((x) => x === "copilot-questions" || x === "copilot-understanding" || x === "copilot-earlier");
    expect(order).toEqual(["copilot-questions", "copilot-understanding", "copilot-earlier"]);
  });

  test("one tab stop, moved with Up/Down/Home/End; no attention colour anywhere", async () => {
    const { el } = render({ understanding: rows });
    const list = el.querySelector<HTMLElement>('[data-slot="copilot-understanding-list"]')!;
    const stop = () => [...list.querySelectorAll<HTMLElement>('[tabindex="0"]')].map((n) => n.dataset.level);
    expect(stop()).toEqual(["2"]);
    expect(list.querySelectorAll('[tabindex="-1"]')).toHaveLength(2);
    act(() => list.querySelector<HTMLElement>('[tabindex="0"]')!.focus());
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(stop()).toEqual(["0"]);
    expect((document.activeElement as HTMLElement).dataset.level).toBe("0");
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    expect(stop()).toEqual(["5"]);
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    expect(stop()).toEqual(["2"]);
    expect(list.querySelector<HTMLElement>('[tabindex="0"]')!.getAttribute("aria-label")).toContain("Billing: 2 of 5. Earned by: retries the charge");
    expect(el.querySelector('[data-slot="copilot-understanding"]')!.innerHTML).not.toContain("attention");
  });

  test("with no bound box it says how to get one", () => {
    const { el } = render({ understanding: [] });
    expect(el.querySelector('[data-slot="copilot-understanding-empty"]')!.textContent).toContain("Bind a box");
  });
});

describe("HOW-131: an answer may be a drawing, and a pin starts from the operator's own words", () => {
  const { answerWords, pinDraft } = require("./copilot-panel") as typeof import("./copilot-panel");
  const boxes = [{ slug: "billing", name: "Billing", element_id: "e-billing" }, { slug: "slack", name: "Slack", element_id: "e-slack" }];

  test("answerWords says the typed and the drawn parts apart", () => {
    expect(answerWords({ answer: { kind: "answer", typed: "", drawn: "added box Retry queue" } })).toBe("Drew: added box Retry queue");
    expect(answerWords({ answer: { kind: "answer", typed: "It waits here", drawn: "added box Retry queue" } })).toBe("It waits here · Drew: added box Retry queue");
    expect(answerWords({ answer: { kind: "answer", typed: "It waits here", drawn: "" } })).toBe("It waits here");
  });

  test("pinDraft: the typed words, else what was drawn; the boxes the question was about are pre-checked", () => {
    expect(pinDraft({ answer: { kind: "answer", typed: " Slack only when urgent ", drawn: "added box X" }, about: ["e-slack", "e-gone"] }, boxes)).toEqual({ text: "Slack only when urgent", boxes: ["slack"] });
    expect(pinDraft({ answer: { kind: "answer", typed: "", drawn: "added box Retry queue" }, about: [] }, boxes)).toEqual({ text: "added box Retry queue", boxes: [] });
  });
});
