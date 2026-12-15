/**
 * HOW-159 — the stage track under a run's header (DESIGN.md The window): five stops on one
 * rule, those passed in `--primary`, the current one marked, and amber and breathing only
 * while the run asks.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { StageTrack, trackStops, trackWords } from "./run/stage-track";

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
});
function mount(node: React.ReactNode): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}
const states = (el: HTMLElement) => [...el.querySelectorAll(".stage-stop")].map((s) => `${s.textContent}:${s.getAttribute("data-state")}`);

describe("trackStops / trackWords", () => {
  test("stages before the current one are past, the current one is now, the rest are ahead", () => {
    expect(trackStops("review", null).map((s) => s.state)).toEqual(["past", "past", "now", "ahead", "ahead"]);
    expect(trackStops("plan", null).map((s) => s.state)).toEqual(["now", "ahead", "ahead", "ahead", "ahead"]);
  });
  test("a run that merged or finished has passed all five", () => {
    expect(trackStops("done", "merged").map((s) => s.state)).toEqual(["past", "past", "past", "past", "past"]);
    expect(trackStops("publish", "finished").every((s) => s.state === "past")).toBe(true);
  });
  test("a run that stopped short keeps the stop it reached", () => {
    expect(trackStops("build", "failed").map((s) => s.state)).toEqual(["past", "now", "ahead", "ahead", "ahead"]);
  });
  test("the track says where the run is in words", () => {
    expect(trackWords("review", null, "needs-input")).toBe("Stage: review, waiting on you");
    expect(trackWords("build", null, "running")).toBe("Stage: build");
    expect(trackWords("done", "merged", "done")).toBe("Stage: done, merged");
    expect(trackWords("build", "failed", "failed-terminal")).toBe("Stage: build, failed");
  });
});

describe("StageTrack", () => {
  test("a running run: a list of five stops, the current one marked, and NOT asking", () => {
    const el = mount(<StageTrack stage="build" ending={null} status="running" />);
    const track = el.querySelector(".stage-track")!;
    expect(track.tagName).toBe("OL");
    expect(track.getAttribute("aria-label")).toBe("Stage: build");
    expect(states(el)).toEqual(["Plan:past", "Build:now", "Review:ahead", "Publish:ahead", "Done:ahead"]);
    expect(el.querySelector('[aria-current="step"]')!.textContent).toBe("Build");
    expect(track.hasAttribute("data-asking")).toBe(false);
    expect(track.hasAttribute("data-stopped")).toBe(false);
  });

  test("a run that asks: the current stop is the asking one, and only then", () => {
    const el = mount(<StageTrack stage="review" ending={null} status="needs-input" />);
    const track = el.querySelector(".stage-track")!;
    expect(track.getAttribute("data-asking")).toBe("true");
    expect(track.getAttribute("aria-label")).toBe("Stage: review, waiting on you");
    expect(states(el)).toEqual(["Plan:past", "Build:past", "Review:now", "Publish:ahead", "Done:ahead"]);
  });

  test("merged: every stop is passed and nothing is marked as now", () => {
    const el = mount(<StageTrack stage="done" ending="merged" status="done" />);
    expect(states(el).every((s) => s.endsWith(":past"))).toBe(true);
    expect(el.querySelector('[aria-current="step"]')).toBeNull();
    expect(el.querySelector(".stage-track")!.hasAttribute("data-asking")).toBe(false);
  });

  test("failed: the stop it reached is kept, quiet — not asking, and marked stopped", () => {
    const el = mount(<StageTrack stage="build" ending="failed" status="failed-terminal" />);
    const track = el.querySelector(".stage-track")!;
    expect(track.getAttribute("data-stopped")).toBe("true");
    expect(track.hasAttribute("data-asking")).toBe(false);
  });

  test("the sheet: passed stops are --primary, amber and the 2.4s breath hang on data-asking alone, and reduced motion stops it", () => {
    const css = readFileSync(join(import.meta.dir, "../public/howdah.css"), "utf8");
    expect(css).toMatch(/\.stage-stop\[data-state="past"\] \.stage-dot \{[^}]*background: var\(--primary\)/);
    // every use of the alarm colour in the track's rules is under [data-asking]
    const trackRules = css.split("\n").filter((l) => l.includes(".stage-"));
    for (const l of trackRules.filter((l) => l.includes("--attention"))) expect(l).toContain(".stage-track[data-asking]");
    expect(css).toMatch(/\.stage-track\[data-asking\] \.stage-stop\[data-state="now"\] \.stage-dot \{[^}]*animation: stage-breathe 2\.4s ease-in-out infinite/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.stage-track\[data-asking\][^}]*animation: none/);
  });
});
