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
