/**
 * HOW-161: the done lane's count is DOM text under the `done` label — "N landed today", 13px,
 * not amber — and there is none when nothing landed. The canvas cannot be read under happy-dom
 * (no 2D context), so what is held here is the text the field sets from the engine's frame.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_DIALS, type SwarmRun } from "./engine";
import { SwarmField, landedLabel } from "./field";

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
});

const NOW = Date.parse("2026-12-24T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const merged = (id: string, h: number): SwarmRun => ({ id, status: "done", stage: "done", ending: "merged", landed_at: ago(h) });
const live: SwarmRun = { id: "a", status: "running", stage: "build", ending: null };

async function draw(runs: SwarmRun[]): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SwarmField runs={runs} dials={DEFAULT_DIALS} visible reducedMotion clockMs={NOW} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  return host;
}

describe("the done lane's count (HOW-161)", () => {
  test("landedLabel", () => {
    expect(landedLabel(0)).toBe("");
    expect(landedLabel(1)).toBe("1 landed today");
    expect(landedLabel(6)).toBe("6 landed today");
  });

  test("the runs that landed in the window are counted, an older one is not, and the count is readable text", async () => {
    const el = await draw([live, merged("m1", 1), merged("m2", 11), merged("old", 13)]);
    const count = el.querySelector<HTMLElement>('[data-slot="swarm-landed"]')!;
    expect(count.hidden).toBe(false);
    expect(count.textContent).toBe("2 landed today");
    expect(count.className).toContain("text-sm");
    expect(count.className).not.toMatch(/attention|uppercase/);
    expect(count.closest("[aria-hidden]")).toBeNull();
  });

  test("with none, there is no count", async () => {
    const el = await draw([live, merged("old", 13)]);
    const count = el.querySelector<HTMLElement>('[data-slot="swarm-landed"]')!;
    expect(count.hidden).toBe(true);
    expect(count.textContent).toBe("");
  });
});
