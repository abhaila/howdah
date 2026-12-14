/**
 * HOW-148: the swarm field — engine.ts's frame, drawn on a 2D canvas. Everything that is a
 * DECISION (where a dot is, how bright, what colour token) is the engine's; this file turns a
 * frame into pixels and decides only when to draw:
 *
 *   - only while `visible`. A panel nobody can see runs no animation frame at all (the Mac app
 *     keeps the page alive behind a closed panel, and a loop there is battery for nothing).
 *   - only while something moves. The engine says so (`frame.moving`), so under reduced motion
 *     — no drift — the loop runs for the length of a fade and stops, and an empty field never
 *     starts one. Data, theme and size changes kick it.
 *
 * COLOURS: every token is a `light-dark()` pair, so reading the custom property gives the
 * unresolved pair, not a colour. A hidden probe element is given `color: var(--token)` and its
 * COMPUTED colour is read; the cache is dropped when the theme attribute or the OS scheme
 * changes. No colour is written in this file.
 *
 * What is READ is DOM text, not canvas text — the five stage names under the field and the
 * cluster's count — so it is selectable, themable and measured by tools/visual like any other
 * text. The canvas itself is one image with a sentence for a name (`describeSwarm`).
 */
import { useEffect, useMemo, useRef } from "react";
import { advance, frame, STAGES, type Dials, type EngineState, type Frame, type SwarmRun } from "./engine";

const HEAD_RADIUS = 4;
const PAD_Y = 14;

/** The field in words, for the canvas's accessible name. Pure. */
export function describeSwarm(runs: readonly SwarmRun[]): string {
  const live = runs.filter((r) => r.ending === null || r.ending === "failed");
  if (live.length === 0) return "No runs in flight.";
  const parts: string[] = [];
  const asking = live.filter((r) => r.status === "needs-input" && r.ending === null).length;
  if (asking > 0) parts.push(`${asking} waiting on you`);
  for (const stage of STAGES) {
    const n = live.filter((r) => r.stage === stage && r.ending === null && r.status !== "needs-input").length;
    if (n > 0) parts.push(`${n} in ${stage}`);
  }
  const failed = live.filter((r) => r.ending === "failed").length;
  if (failed > 0) parts.push(`${failed} failed`);
  return `${live.length} ${live.length === 1 ? "run" : "runs"}: ${parts.join(", ")}.`;
}

type Resolve = (token: string) => string;

function paint(ctx: CanvasRenderingContext2D, f: Frame, w: number, h: number, colour: Resolve, breathDepth: number): void {
  ctx.clearRect(0, 0, w, h);
  const px = (x: number): number => x * w;
  const py = (y: number): number => PAD_Y + y * (h - 2 * PAD_Y);
  // a crowded field (many runs waiting at once cannot be merged) gets smaller heads, so
  // neighbouring lanes stay apart; the 1.4x of a waiting head is relative and is kept
  const head = Math.max(2, Math.min(HEAD_RADIUS, ((h - 2 * PAD_Y) / Math.max(1, f.dots.length)) * 0.42));

  // the four column rules
  ctx.globalAlpha = 1;
  ctx.strokeStyle = colour("--border");
  ctx.lineWidth = 1;
  for (let c = 1; c < f.columns.length; c++) {
    const x = Math.round((c / f.columns.length) * w) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }

  ctx.lineCap = "round";
  for (const d of f.dots) {
    const x = px(d.x);
    const y = py(d.y);
    const ink = colour(d.colour);
    // the lane: a hairline from the left edge to the head
    ctx.globalAlpha = d.alpha * 0.28;
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(x, y);
    ctx.stroke();
    // its particles, each a streak as long as it is fast
    ctx.globalAlpha = d.alpha * 0.9;
    ctx.lineWidth = 2;
    for (const p of d.particles) {
      ctx.beginPath();
      ctx.moveTo(px(p.tail), y);
      ctx.lineTo(px(p.x), y);
      ctx.stroke();
    }
    // the head — cross-faded between the token it was and the token it is becoming
    const r = head * d.scale * (1 + breathDepth * d.breath);
    const disc = (token: string, alpha: number): void => {
      if (alpha <= 0) return;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = colour(token);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    };
    disc(d.colourFrom, d.alpha * (1 - d.colourMix));
    disc(d.colourTo, d.alpha * d.colourMix);
    if (d.breathing) {
      ctx.globalAlpha = d.alpha * (0.3 + 0.14 * d.breath);
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 3.5 + 1.5 * d.breath, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (d.kind === "cluster") {
      ctx.globalAlpha = d.alpha * 0.55;
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 3, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  for (const b of f.bursts) {
    const x = px(b.x);
    const y = py(b.y);
    const inner = head + b.progress * 16;
    const outer = inner + 7 * (1 - b.progress) + 1;
    ctx.globalAlpha = 1 - b.progress;
    ctx.strokeStyle = colour(b.colour);
    ctx.lineWidth = 1.5;
    for (let k = 0; k < b.rays; k++) {
      const a = (k / b.rays) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(x + Math.cos(a) * inner, y + Math.sin(a) * inner);
      ctx.lineTo(x + Math.cos(a) * outer, y + Math.sin(a) * outer);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

export function SwarmField({ runs, dials, visible, reducedMotion }: {
  runs: readonly SwarmRun[];
  dials: Dials;
  /** draw at all: the page is on screen (and, in the Mac app, the panel is shown) */
  visible: boolean;
  reducedMotion: boolean;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const count = useRef<HTMLSpanElement>(null);
  const state = useRef<EngineState | null>(null);
  const raf = useRef<number | null>(null);
  const colours = useRef(new Map<string, string>());
  const live = useRef({ visible, reducedMotion, dials });
  live.current = { visible, reducedMotion, dials };

  // the loop: one frame, and another only while the engine says something is moving
  const kick = useRef<() => void>(() => {});
  useEffect(() => {
    const resolve: Resolve = (token) => {
      const hit = colours.current.get(token);
      if (hit !== undefined) return hit;
      const el = probe.current;
      if (!el) return "";
      el.style.color = `var(${token})`;
      const value = getComputedStyle(el).color;
      colours.current.set(token, value);
      return value;
    };
    const step = (): void => {
      raf.current = null;
      const el = canvas.current;
      const box = wrap.current;
      const { visible: on, reducedMotion: rm, dials: d } = live.current;
      if (!el || !box || !state.current || !on) return;
      const ctx = el.getContext("2d");
      if (!ctx) return;
      const w = box.clientWidth;
      const h = box.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
        el.width = Math.round(w * dpr);
        el.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const f = frame(state.current, performance.now(), d, { reducedMotion: rm });
      paint(ctx, f, w, h, resolve, d.breathDepth);
      // the cluster's count is text, so it is an element placed beside its dot
      const label = count.current;
      const cluster = f.dots.find((dot) => dot.kind === "cluster");
      if (label) {
        if (!cluster) label.hidden = true;
        else {
          const text = `${cluster.count} runs`;
          if (label.textContent !== text) label.textContent = text;
          label.hidden = false;
          const x = cluster.x * w;
          const left = x + 14 + label.offsetWidth > w ? x - 14 - label.offsetWidth : x + 14;
          label.style.transform = `translate(${Math.round(left)}px, ${Math.round(PAD_Y + cluster.y * (h - 2 * PAD_Y) - label.offsetHeight / 2)}px)`;
        }
      }
      if (f.moving) kick.current();
    };
    kick.current = () => {
      if (raf.current !== null || !live.current.visible) return;
      raf.current = requestAnimationFrame(step);
    };
    const retheme = (): void => { colours.current.clear(); kick.current(); };
    const themed = typeof MutationObserver === "undefined" ? null : new MutationObserver(retheme);
    themed?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const scheme = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    scheme?.addEventListener?.("change", retheme);
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => kick.current());
    if (wrap.current) sized?.observe(wrap.current);
    return () => {
      themed?.disconnect();
      scheme?.removeEventListener?.("change", retheme);
      sized?.disconnect();
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      raf.current = null;
      kick.current = () => {};
    };
  }, []);

  // facts go into the engine when the data changes, not per frame
  useEffect(() => {
    state.current = advance(state.current, runs, performance.now(), dials, { reducedMotion });
    kick.current();
  }, [runs, dials, reducedMotion]);

  // hidden: the pending frame is dropped. shown again: draw.
  useEffect(() => {
    if (visible) kick.current();
    else if (raf.current !== null) { cancelAnimationFrame(raf.current); raf.current = null; }
  }, [visible]);

  const label = useMemo(() => describeSwarm(runs), [runs]);
  return (
    <div data-slot="swarm-field" className="flex flex-col gap-1">
      <div ref={wrap} className="relative h-44 w-full">
        <canvas ref={canvas} role="img" aria-label={label} className="absolute inset-0 size-full" />
        <span ref={count} hidden className="pointer-events-none absolute top-0 left-0 text-xs text-muted-foreground" />
        <span ref={probe} hidden aria-hidden />
      </div>
      <div className="grid grid-cols-5 text-center text-xs text-muted-foreground" aria-hidden>
        {STAGES.map((stage) => <span key={stage}>{stage}</span>)}
      </div>
    </div>
  );
}
