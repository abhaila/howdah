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
 * What is READ is DOM text, not canvas text — the five stage names across the top of the well, the
 * cluster's count and (HOW-161) "N landed today" under `done` — so it is selectable, themable and measured by tools/visual like any other
 * text. The canvas itself is one image with a sentence for a name (`describeSwarm`).
 *
 * HOW-159: the ground is `--night` (DESIGN.md: "the ground of every live surface", the same in
 * both themes), and the field has a second shape, `variant="strip"` — the same engine, frame and
 * paint in ONE 34px row for a screen's header (swarm/live-strip.tsx): no stage names, the lanes
 * use the whole height, and every mark is smaller. The strip's words are its host's DOM text.
 */
import { useEffect, useMemo, useRef } from "react";
import { advance, frame, STAGES, type Dials, type EngineState, type Frame, type SwarmRun } from "./engine";

const HEAD_RADIUS = 3.2;
/**
 * Where the lanes sit and how big a mark is. The well keeps its stage names across the top, so
 * its lanes start below them; the strip has no names and gives the lanes its whole height.
 */
interface Geometry { top: number; bottom: number; /** a fixed mark scale; null = grown with the field's height */ scale: number | null }
const WELL: Geometry = { top: 34, bottom: 14, scale: null };
const STRIP: Geometry = { top: 6, bottom: 6, scale: 0.6 };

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

/** HOW-161: the count under `done` — "6 landed today", or nothing at all when none did. Pure. */
export function landedLabel(n: number): string {
  return n > 0 ? `${n} landed today` : "";
}

type Resolve = (token: string) => string;
type RGB = [number, number, number];

/** FNV-1a → [0, 1): a deterministic number per (seed, k), so the picture holds still between frames */
function hash(seed: string, k: number): number {
  let h = 2166136261;
  const s = `${seed}:${k}`;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}

/** a computed colour ("rgb(r, g, b)" / "rgba(...)") as numbers; black when it cannot be read */
function rgb(css: string): RGB {
  const m = css.match(/[\d.]+/g);
  return m && m.length >= 3 ? [Number(m[0]), Number(m[1]), Number(m[2])] : [0, 0, 0];
}
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const rgba = (c: RGB, a: number): string => `rgba(${c[0] | 0}, ${c[1] | 0}, ${c[2] | 0}, ${Math.max(0, Math.min(1, a))})`;
const WHITE: RGB = [255, 255, 255];

/** the well's still dust: denser in plan, where work has not yet taken a lane */
const STARS = Array.from({ length: 150 }, (_, k) => {
  const left = k < 95;
  return {
    x: left ? Math.pow(hash("star-x", k), 1.7) * 0.32 : hash("star-x", k),
    y: hash("star-y", k),
    r: 0.35 + hash("star-r", k) * 0.75,
    a: (left ? 0.22 : 0.08) + hash("star-a", k) * (left ? 0.38 : 0.16),
  };
});

/**
 * One frame on the well. The well is always night (its element is `color-scheme: dark`, so every
 * token resolves to its dark half here whatever the page's theme), and light ADDS on it: lanes
 * are dust that tightens into a comet at the run's head, the head is a core with a bloom, and a
 * merge is a spray of rays and sparks. Everything that moves is the engine's; the scatter of a
 * particle about its lane, its size and its brightness are fixed per particle by `hash`.
 */
function paint(ctx: CanvasRenderingContext2D, f: Frame, w: number, h: number, colour: Resolve, breathDepth: number, geo: Geometry, landedRows: number): void {
  const TOP = geo.top;
  const BOTTOM = geo.bottom;
  const ground = rgb(colour("--night"));
  const inset = rgb(colour("--bg-inset"));
  const rule = rgb(colour("--border"));
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  // the well: a faint lift in the middle, darker at the edges
  const g = ctx.createRadialGradient(w * 0.55, h * 0.55, 0, w * 0.55, h * 0.55, Math.max(w, h) * 0.75);
  g.addColorStop(0, rgba(mix(ground, inset, 0.55), 1));
  g.addColorStop(1, rgba(mix(ground, [0, 0, 0], 0.35), 1));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  const laneTop = TOP;
  const laneH = h - TOP - BOTTOM;
  const px = (x: number): number => 8 + x * (w - 16);
  const py = (y: number): number => laneTop + y * laneH;
  // the panel's well is ~224px tall; a browser tab's can be three times that, and every mark
  // grows with it so a big field is not the small one with more empty space
  const k = geo.scale ?? Math.max(1, Math.min(2.6, h / 224));
  // a landed dot (HOW-161) has a row of the done column's own, not a lane
  const gap = laneH / Math.max(1, f.dots.filter((d) => d.kind !== "landed").length);
  const landedHead = Math.max(1.8, Math.min(HEAD_RADIUS * k, (laneH / Math.max(1, landedRows)) * 0.3));
  const head = Math.max(1.8, Math.min(HEAD_RADIUS * k, gap * 0.3));
  const spreadMax = Math.min(12 * k, gap * 0.38);

  // the four stage rules, dashed and faint
  ctx.strokeStyle = rgba(rule, 0.9);
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  for (let c = 1; c < f.columns.length; c++) {
    const x = Math.round((c / f.columns.length) * w) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, TOP - 6);
    ctx.lineTo(x, h - 8);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  ctx.globalCompositeOperation = "lighter";
  const dust = rgb(colour("--status-running"));
  for (const s of STARS) {
    ctx.fillStyle = rgba(dust, s.a * (f.dimmed ? 0.6 : 1));
    ctx.beginPath();
    ctx.arc(s.x * w, TOP - 4 + s.y * (h - TOP), s.r * Math.sqrt(k), 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.lineCap = "round";
  for (const d of f.dots) {
    const x = px(d.x);
    const y = py(d.y);
    const ink = mix(rgb(colour(d.colourFrom)), rgb(colour(d.colourTo)), d.colourMix);
    const hot = mix(ink, WHITE, 0.3);
    const len = Math.max(1, x - 8);
    const still = d.kind === "landed";

    // the lane: dust drifting toward the head, pulled into a thin stream as it arrives
    if (!still) d.particles.forEach((p, n) => {
      const t = Math.min(1, Math.max(0, (p.x * (w - 16)) / len));
      const along = 1 - Math.pow(1 - t, 2.2);
      const xx = 8 + along * len;
      const spread = spreadMax * Math.pow(1 - along, 0.7) + 0.8;
      const yy = y + (hash(d.id, n) - 0.5) * 2 * spread;
      const a = d.alpha * (0.1 + 0.8 * Math.pow(along, 1.5));
      const size = (0.55 + hash(d.id, n + 999) * 0.9) * Math.sqrt(k);
      const streak = (p.x - p.tail) * (w - 16) * (0.2 + 0.5 * along);
      if (streak > 0.5) {
        ctx.strokeStyle = rgba(ink, a * 0.3);
        ctx.lineWidth = size * 0.8;
        ctx.beginPath();
        ctx.moveTo(xx - streak, yy);
        ctx.lineTo(xx, yy);
        ctx.stroke();
      }
      ctx.fillStyle = rgba(along > 0.95 ? hot : ink, a);
      ctx.beginPath();
      ctx.arc(xx, yy, size, 0, Math.PI * 2);
      ctx.fill();
    });

    // the comet: a tight body just behind the head that shimmers as the lane moves
    const phase = d.particles[0] ? d.particles[0].x : 0;
    const body = Math.min(72 * k, len) * (0.6 + 0.4 * d.scale);
    // a lane that has barely left plan has a short comet, and fewer grains, or they pile into a bar
    const grains = still ? 0 : Math.round(40 * Math.sqrt(k) * Math.min(1, len / (90 * k)));
    for (let g = 0; g < grains; g++) {
      const u = Math.pow((hash(d.id, g + 500) + phase * 3) % 1, 1.8);
      const xx = x - u * body;
      const yy = y + (hash(d.id, g + 700) - 0.5) * 2 * (0.8 + Math.sqrt(u) * spreadMax * 0.7);
      ctx.fillStyle = rgba(u < 0.15 ? hot : ink, d.alpha * (0.8 - 0.65 * u));
      ctx.beginPath();
      ctx.arc(xx, yy, (0.5 + (1 - u) * 0.8) * Math.sqrt(k), 0, Math.PI * 2);
      ctx.fill();
    }

    // the head: a bloom, then a core
    const r = (still ? landedHead : head) * d.scale * (1 + breathDepth * d.breath);
    const amber = d.colourTo === "--attention" ? d.colourMix : d.colourFrom === "--attention" ? 1 - d.colourMix : 0;
    // a landed dot's bloom is small: it is settled, not arriving
    const bloom = r * (still ? 3 : 6 + 3.5 * amber) * (1 + 0.15 * d.breath);
    const halo = ctx.createRadialGradient(x, y, 0, x, y, bloom);
    halo.addColorStop(0, rgba(ink, d.alpha * (0.42 + 0.4 * amber)));
    halo.addColorStop(0.3, rgba(ink, d.alpha * (0.16 + 0.12 * amber)));
    halo.addColorStop(1, rgba(ink, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(x, y, bloom, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = rgba(ink, d.alpha);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = rgba(WHITE, d.alpha * 0.6);
    ctx.beginPath();
    ctx.arc(x, y, r * 0.35, 0, Math.PI * 2);
    ctx.fill();
    if (d.kind === "cluster") {
      ctx.strokeStyle = rgba(ink, d.alpha * 0.55);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(x, y, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // a merge: rays of uneven length and sparks flung past them, fading together
  for (const b of f.bursts) {
    const x = px(b.x);
    const y = py(b.y);
    const ink = rgb(colour("--status-running"));
    const fade = 1 - b.progress;
    const rays = Math.max(b.rays, 24);
    for (let r = 0; r < rays; r++) {
      const a = (r / rays) * Math.PI * 2 + hash(b.id, r) * 0.2;
      const reach = (10 + hash(b.id, r + 40) * 22) * k * (0.35 + 0.65 * Math.sqrt(b.progress));
      const inner = head + reach * 0.35;
      const grad = ctx.createLinearGradient(x + Math.cos(a) * inner, y + Math.sin(a) * inner, x + Math.cos(a) * reach, y + Math.sin(a) * reach);
      grad.addColorStop(0, rgba(mix(ink, WHITE, 0.4), fade * 0.9));
      grad.addColorStop(1, rgba(ink, 0));
      ctx.strokeStyle = grad;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(x + Math.cos(a) * inner, y + Math.sin(a) * inner);
      ctx.lineTo(x + Math.cos(a) * reach, y + Math.sin(a) * reach);
      ctx.stroke();
      const spark = reach * (1.15 + hash(b.id, r + 80) * 0.5);
      ctx.fillStyle = rgba(ink, fade * 0.7);
      ctx.beginPath();
      ctx.arc(x + Math.cos(a) * spark, y + Math.sin(a) * spark, 0.7, 0, Math.PI * 2);
      ctx.fill();
    }
    const core = ctx.createRadialGradient(x, y, 0, x, y, 14 * k * (1 - 0.5 * b.progress));
    core.addColorStop(0, rgba(WHITE, fade * 0.8));
    core.addColorStop(1, rgba(ink, 0));
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(x, y, 14 * k, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
}

export function SwarmField({ runs, dials, visible, reducedMotion, tall = false, clockMs, variant = "well" }: {
  runs: readonly SwarmRun[];
  /** HOW-161: the wall time the runs are as of — a replay's moment; the clock now when absent */
  clockMs?: number;
  dials: Dials;
  /** draw at all: the page is on screen (and, in the Mac app, the panel is shown) */
  visible: boolean;
  reducedMotion: boolean;
  /** a browser tab: the well takes most of the window's height instead of the panel's 224px */
  tall?: boolean;
  /** `strip`: one row for a screen's header, filling its host; the host is the frame and says the words */
  variant?: "well" | "strip";
}) {
  const geo = variant === "strip" ? STRIP : WELL;
  const geometry = useRef(geo);
  geometry.current = geo;
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const count = useRef<HTMLSpanElement>(null);
  const landed = useRef<HTMLSpanElement>(null);
  const state = useRef<EngineState | null>(null);
  const raf = useRef<number | null>(null);
  const colours = useRef(new Map<string, string>());
  const live = useRef({ visible, reducedMotion, dials, clockMs });
  live.current = { visible, reducedMotion, dials, clockMs };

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
      const f = frame(state.current, performance.now(), d, { reducedMotion: rm });
      // HOW-161: the runs that landed today, counted under `done` (text, so it is set first)
      const today = landed.current;
      if (today) {
        const text = landedLabel(f.landed);
        if (today.textContent !== text) today.textContent = text;
        today.hidden = text === "";
      }
      const ctx = el.getContext("2d");
      if (!ctx) return;
      const w = box.clientWidth;
      const h = box.clientHeight;
      // not laid out (the strip's field is hidden where its header has no room): no frame, and no
      // loop — the ResizeObserver below kicks it again when it has a box
      if (w === 0 || h === 0) return;
      const dpr = window.devicePixelRatio || 1;
      if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
        el.width = Math.round(w * dpr);
        el.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const { top: TOP, bottom: BOTTOM } = geometry.current;
      paint(ctx, f, w, h, resolve, d.breathDepth, geometry.current, d.landedDots);
      // the cluster's count is text, so it is an element placed beside its dot
      const label = count.current;
      const cluster = f.dots.find((dot) => dot.kind === "cluster");
      if (label) {
        if (!cluster) label.hidden = true;
        else {
          const text = `${cluster.count} runs`;
          if (label.textContent !== text) label.textContent = text;
          label.hidden = false;
          const x = 8 + cluster.x * (w - 16);
          const left = x + 14 + label.offsetWidth > w ? x - 14 - label.offsetWidth : x + 14;
          label.style.transform = `translate(${Math.round(left)}px, ${Math.round(TOP + cluster.y * (h - TOP - BOTTOM) - label.offsetHeight / 2)}px)`;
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
    // the engine never reads a clock: the wall time this fold stands for is handed to it
    state.current = advance(state.current, runs, performance.now(), dials, { reducedMotion, wallNow: live.current.clockMs ?? Date.now() });
    kick.current();
  }, [runs, dials, reducedMotion]);

  // hidden: the pending frame is dropped. shown again: draw.
  useEffect(() => {
    if (visible) kick.current();
    else if (raf.current !== null) { cancelAnimationFrame(raf.current); raf.current = null; }
  }, [visible]);

  const label = useMemo(() => describeSwarm(runs), [runs]);
  if (variant === "strip") {
    return (
      <div data-slot="swarm-field" data-variant="strip" ref={wrap} className="absolute inset-0 overflow-hidden [color-scheme:dark]">
        <canvas ref={canvas} role="img" aria-label={label} className="absolute inset-0 size-full" />
        <span ref={probe} hidden aria-hidden />
      </div>
    );
  }
  return (
    <div
      data-slot="swarm-field"
      ref={wrap}
      className={`relative ${tall ? "h-[clamp(14rem,58dvh,44rem)]" : "h-56"} w-full overflow-hidden rounded-[var(--radius-card)] border border-border bg-night [color-scheme:dark]`}
    >
      <canvas ref={canvas} role="img" aria-label={label} className="absolute inset-0 size-full" />
      <div className="pointer-events-none absolute inset-x-0 top-0 grid grid-cols-5 pt-2 text-center text-xs text-muted-foreground" aria-hidden>
        {STAGES.map((stage) => <span key={stage}>{stage}</span>)}
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-0 grid grid-cols-5 pt-6 text-center">
        <span ref={landed} hidden data-slot="swarm-landed" className="col-start-5 text-sm text-muted-foreground" />
      </div>
      <span ref={count} hidden className="pointer-events-none absolute top-0 left-0 text-xs text-muted-foreground" />
      <span ref={probe} hidden aria-hidden />
    </div>
  );
}
