#!/usr/bin/env node
/**
 * HOW-68 baseline screenshots + audits.
 *
 *   node shoot.mjs                 # everything
 *   node shoot.mjs dark-run-done   # only shots whose name contains the argument
 *
 * Needs the viewer on :4799 over <scratch>/home and the empty-home viewer on the next port
 * (see README.md). Writes shots/*.png, shots/audit.json (per-screen measurements),
 * shots/dialogs.json (Escape behaviour) and shots/failures.json (steps that threw) — which
 * analyze.py turns into the STANDARDS gate.
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

import { tmpdir } from "node:os";
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(process.env.HOWDAH_VISUAL_OUT ?? join(tmpdir(), "howdah-visual"), "shots");
mkdirSync(OUT, { recursive: true });
const BASE = process.env.HOWDAH_BASE ?? `http://localhost:${process.env.HOWDAH_VISUAL_PORT ?? 4799}`;
const only = process.argv[2];
/** STEPS=<regex>: run only the steps whose name matches (each such step must start with its own `go`) */
const stepRe = process.env.STEPS ? new RegExp(process.env.STEPS) : null;

const R = {
  done: "implement-ticket-mhs8q2lf",
  prose: "implement-ticket-mhv2k9qd",
  long: "implement-ticket-how-431-add-rate-limit-headers-to-the-public-api-gateway-and-document-them-mhv3a7xw",
  question: "quick-task-mhv41c0p",
  effect: "implement-ticket-mhv4d2e8",
  failed: "implement-ticket-mhq17zzb",
  aborted: "implement-ticket-mhp90aa1",
  dead: "write-doc-mhv5t0c3",
  live: "implement-ticket-mhv6live",
  paused: "implement-ticket-mhv1p4uz",
  maxvisits: "implement-ticket-mhv0b1ne",
  unauth: "research-mhuz6r4k",
  stuck: "quick-task-mhv5c8aa",
  planAwait: "plan-feature-mhv3zz10",
  parent: "plan-feature-mhu7d3k2",
  childStacked: "plan-feature-mhu7d3k2--api-handler",
  slice: "implement-slice-mhv2ghst",
  draftReady: "draft-graph-mhv4r1aa",
  draftSaved: "draft-graph-mhs0p7bb",
  research: "research-mht4n8s2",
  // HOW-68: the states added for the design review (seed.ts section O, live.ts)
  parallelDone: "review-change-mhv5pa7l",
  parallelParked: "review-change-mhv6pb2x",
  timeout: "quick-task-mhv6t1mo",
  noProgress: "implement-ticket-mhv5np0g",
  repairStalled: "implement-ticket-mhv3rs7l",
  staleBase: "implement-slice-mhv2st4b",
  drift: "implement-slice-mhv1dr1f",
  gated: "gated-publish-mhv4ga9t",
  permission: "quick-task-mhv6pm3x",
  elicitation: "research-mhv6el1c",
  softStopped: "quick-task-mhv6ss0p",
  queued: "quick-task-mhv7q0ue",
  failedRecoverable: "quick-task-mhv6fr2k",
  unverified: "quick-task-mho1k3p1",
  evidenceFailed: "implement-ticket-mhs2ev1d",
  stackedWaiting: "plan-feature-mhu7d3k2--audit-export",
  contextExhausted: "quick-task-mhu1x0d7",
  // the confirming review's stress run (seed.ts section P): 600+ transcript items, a 6,000-character line, a large JSON result, a 300-character unbroken token
  longTranscript: "quick-task-mhv7long",
  // the final pass (seed.ts section Q): a 14-poll run, a PR known only from its summary, two PRs, and what the harness said about each tool call
  polled: "implement-ticket-mhv8poll",
  prFromSummary: "implement-ticket-mhv8nofg",
  twoPrs: "plan-feature-mhu7d3k2--two-prs",
  toolVerdicts: "quick-task-mhv8tool",
};
/** the second viewer serve.sh starts over the EMPTY home: no runs, workspaces, local graphs or proposals */
const EMPTY = process.env.HOWDAH_EMPTY_BASE ?? `http://localhost:${Number(process.env.HOWDAH_VISUAL_PORT ?? 4799) + 1}`;

const audits = {};
/** HOW-110/HOW-114: what the Feature page's canvas step measured — overlay drift, the Esc order, the palette, the theme */
const canvas = {};
/** HOW-110: every request that left the loopback host, from any page of the session */
const offHost = [];
const dialogs = [];
const failures = [];
const made = [];

/** everything measured in the page, in one evaluate */
const AUDIT = () => {
  // what a closed <details> holds is laid out but not shown, and opening it is the way to it
  const shut = (e) => { const d = e.closest("details:not([open])"); return !!d && !e.closest("summary"); };
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !shut(e); };
  const sel = (e) => { let s = e.tagName.toLowerCase(); if (e.id) s += "#" + e.id; const c = (typeof e.className === "string" ? e.className : "").trim().split(/\s+/).filter(Boolean).slice(0, 3).join("."); if (c) s += "." + c; return s; };
  const path = (e) => { const p = []; for (let n = e, i = 0; n && n !== document.body && i < 3; n = n.parentElement, i++) p.unshift(sel(n)); return p.join(" > "); };
  const txt = (e) => (e.innerText || e.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 70);
  const inView = (e) => { const r = e.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth; };
  // Two things that clip or sit off-view BY DESIGN, and were reported as defects:
  //   a visually-hidden label (`sr-only`: a 1px box clipping its own text, for screen readers);
  //   React Flow's canvas, and the Feature page's drawing — a pannable viewport whose content is meant to extend past the pane
  //   and is reached by panning, zooming and "Show the whole graph", not by a scrollbar.
  const srOnly = (e) => { for (let n = e; n && n !== document.body; n = n.parentElement) { const s = getComputedStyle(n); if (n.classList.contains("sr-only") || (s.position === "absolute" && s.clip !== "auto" && n.clientWidth <= 1 && n.clientHeight <= 1) || s.clipPath === "inset(50%)") return true; } return false; };
  // HOW-114: the Feature page's drawing is the same kind of viewport — Excalidraw's canvas and the
  // glyph overlay positioned on it, where a box (and its glyph) past the edge is reached by panning
  const inCanvas = (e) => !!e.closest(".react-flow, [data-slot=feature-canvas]");
  const exempt = (e) => srOnly(e) || inCanvas(e);
  // a control that is switched off: exempt from WCAG contrast, and counted separately so a
  // contrast FAILURE means live text
  const isDisabled = (e) => !!e.closest(":disabled, [aria-disabled='true'], [data-disabled], [data-off]") && !e.closest("[aria-busy='true']");

  // text-bearing elements: those with a direct non-empty text node
  const textEls = [...document.body.querySelectorAll("*")].filter((e) => vis(e) && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
  const fonts = {}, sizes = {};
  for (const e of textEls) {
    const s = getComputedStyle(e);
    const fam = s.fontFamily.split(",")[0].trim().replace(/["']/g, "");
    (fonts[fam] ??= { count: 0, samples: [] }).count++;
    if (fonts[fam].samples.length < 6 && !fonts[fam].samples.includes(sel(e))) fonts[fam].samples.push(sel(e));
    const key = s.fontSize;
    (sizes[key] ??= { count: 0, samples: [] }).count++;
    if (sizes[key].samples.length < 4 && !sizes[key].samples.includes(sel(e))) sizes[key].samples.push(sel(e));
  }

  // clipped: overflow hidden/clip in an axis whose content is bigger than the box
  const clipped = [];
  for (const e of document.body.querySelectorAll("*")) {
    if (!vis(e) || exempt(e)) continue;
    const s = getComputedStyle(e);
    const y = (s.overflowY === "hidden" || s.overflowY === "clip") && e.scrollHeight > e.clientHeight + 4;
    const x = (s.overflowX === "hidden" || s.overflowX === "clip") && e.scrollWidth > e.clientWidth + 4 && s.textOverflow !== "ellipsis";
    if ((y || x) && e.clientHeight > 0 && s.webkitLineClamp === "none")
      clipped.push({ el: path(e), axis: `${x ? "x" : ""}${y ? "y" : ""}`, client: [e.clientWidth, e.clientHeight], scroll: [e.scrollWidth, e.scrollHeight], text: txt(e).slice(0, 50) });
  }
  // does the document itself scroll, or does anything?
  const de = document.scrollingElement;
  const scrollers = [...document.body.querySelectorAll("*")].filter((e) => vis(e) && /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4).map((e) => ({ el: sel(e), client: e.clientHeight, scroll: e.scrollHeight }));
  // content below the fold that no scroller can reach
  const main = document.querySelector("main");
  const unreachable = [];
  if (main) for (const e of main.querySelectorAll("*")) {
    if (!vis(e) || e.children.length || exempt(e)) continue;
    const r = e.getBoundingClientRect();
    if (r.top >= innerHeight - 1 || r.left >= innerWidth - 1) {
      let ok = false;
      for (let n = e.parentElement; n; n = n.parentElement) {
        const s = getComputedStyle(n);
        if ((/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1 && r.top >= innerHeight - 1) || (/(auto|scroll)/.test(s.overflowX) && n.scrollWidth > n.clientWidth + 1 && r.left >= innerWidth - 1)) { ok = true; break; }
        if (n === document.documentElement) { const d = document.scrollingElement; if ((r.top >= innerHeight - 1 && d.scrollHeight > d.clientHeight + 1 && getComputedStyle(document.body).overflowY !== "hidden" && s.overflowY !== "hidden") || (r.left >= innerWidth - 1 && d.scrollWidth > d.clientWidth + 1)) ok = true; }
      }
      if (!ok && unreachable.length < 12) unreachable.push({ el: path(e), text: txt(e).slice(0, 50), top: Math.round(r.top), left: Math.round(r.left) });
    }
  }

  // ellipsis with no way to read the value
  const truncated = [];
  for (const e of document.body.querySelectorAll("*")) {
    // far up a long transcript the browser skips the row (content-visibility: auto), so its
    // Truncate has not measured yet; it does the moment the row is scrolled to
    if (!vis(e) || (e.checkVisibility && !e.checkVisibility({ contentVisibilityAuto: true }))) continue;
    const s = getComputedStyle(e);
    const single = s.textOverflow === "ellipsis" && e.scrollWidth > e.clientWidth + 1;
    const clamp = s.webkitLineClamp !== "none" && e.scrollHeight > e.clientHeight + 1;
    if (!single && !clamp) continue;
    let escape = null;
    for (let n = e; n && n !== document.body; n = n.parentElement) {
      if (n.getAttribute("title")) { escape = "title"; break; }
      if (n.hasAttribute("data-tooltip") || n.getAttribute("aria-describedby")) { escape = "tooltip"; break; }
    }
    const link = e.closest("a,button");
    truncated.push({ el: path(e), kind: single ? "ellipsis" : "line-clamp", shown: [e.clientWidth, e.scrollWidth], text: (e.textContent || "").trim().slice(0, 90), escape, inside: link ? link.tagName.toLowerCase() : null });
  }

  // hit areas
  const small = [];
  for (const e of document.body.querySelectorAll("button, a[href], input, select, textarea, [role=tab], [role=button], [role=checkbox], summary")) {
    if (!vis(e) || !inView(e)) continue;
    const r = e.getBoundingClientRect();
    if (e.tagName === "INPUT" && (e.type === "hidden")) continue;
    // a canvas the operator zoomed OUT ("Show the whole graph") shrinks its controls with it, as
    // browser zoom would: the target rule is judged at 100%, where every card and caption is ≥24px
    const flow = e.closest(".react-flow__viewport");
    if (flow && new DOMMatrixReadOnly(getComputedStyle(flow).transform).a < 0.999) continue;
    if (r.width < 24 || r.height < 24) small.push({ el: path(e), w: Math.round(r.width), h: Math.round(r.height), text: txt(e).slice(0, 40) });
  }

  // contrast
  const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) { const o = c.match(/oklch|oklab|color\(/); return o ? null : null; } const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; };
  const cvs = document.createElement("canvas"); cvs.width = cvs.height = 1; const cx = cvs.getContext("2d", { willReadFrequently: true });
  const toRgb = (c) => { const p = parse(c); if (p) return p; cx.clearRect(0, 0, 1, 1); cx.fillStyle = "#000"; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 }; };
  const over = (f, b) => ({ r: f.r * f.a + b.r * (1 - f.a), g: f.g * f.a + b.g * (1 - f.a), b: f.b * f.a + b.b * (1 - f.a), a: 1 });
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const bgOf = (e) => { const stack = []; for (let n = e; n; n = n.parentElement) { const s = getComputedStyle(n); if (s.backgroundImage !== "none") return null; const c = toRgb(s.backgroundColor); if (c.a > 0) { stack.push(c); if (c.a >= 1) break; } } let base = { r: 255, g: 255, b: 255, a: 1 }; const root = toRgb(getComputedStyle(document.documentElement).backgroundColor); if (root.a > 0) base = root; if (stack.length && stack.at(-1).a >= 1) base = stack.pop(); for (const c of stack.reverse()) base = over(c, base); return base; };
  const contrast = {};
  for (const e of textEls) {
    if (!inView(e) || srOnly(e)) continue;
    const s = getComputedStyle(e);
    if (Number(s.opacity) === 0) continue;
    const bg = bgOf(e); if (!bg) continue;
    let op = 1; for (let n = e; n; n = n.parentElement) op *= Number(getComputedStyle(n).opacity);
    const fgRaw = toRgb(s.color); const fg = over({ ...fgRaw, a: fgRaw.a * op }, bg);
    const l1 = lum(fg), l2 = lum(bg); const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const px = parseFloat(s.fontSize); const bold = Number(s.fontWeight) >= 700;
    const need = px >= 24 || (px >= 18.66 && bold) ? 3 : 4.5;
    if (ratio < need) {
      const hex = (c) => "#" + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
      const key = `${hex(fg)} on ${hex(bg)}`;
      const row = (contrast[key] ??= { ratio: Math.round(ratio * 100) / 100, need, count: 0, disabled: 0, sizes: [], samples: [] });
      row.count++; if (isDisabled(e)) row.disabled++; if (!row.sizes.includes(s.fontSize)) row.sizes.push(s.fontSize);
      if (row.samples.length < 4) row.samples.push(`${sel(e)} "${txt(e).slice(0, 30)}"`);
    }
  }
  return {
    viewport: [innerWidth, innerHeight], doc: { clientH: de.clientHeight, scrollH: de.scrollHeight, clientW: de.clientWidth, scrollW: de.scrollWidth, bodyOverflow: getComputedStyle(document.body).overflow, htmlOverflow: getComputedStyle(document.documentElement).overflow },
    fonts, sizes, clipped: clipped.slice(0, 40), scrollers, unreachable, truncated: truncated.slice(0, 60), small: small.slice(0, 60), contrast,
  };
};

/** Tab through the page; report focus stops with no visible ring by computed style */
async function focusAudit(page, max = 40) {
  const rows = [];
  await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); });
  await page.mouse.click(2, 2).catch(() => {});
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    const r = await page.evaluate(() => {
      const e = document.activeElement; if (!e || e === document.body) return null;
      const s = getComputedStyle(e);
      const sel = e.tagName.toLowerCase() + (typeof e.className === "string" && e.className ? "." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
      const rect = e.getBoundingClientRect();
      // a ring may be drawn on a wrapper (:focus-within) — look two levels up as well
      let wrapper = false;
      for (let n = e.parentElement, k = 0; n && k < 2; n = n.parentElement, k++) { const ps = getComputedStyle(n); if (n.matches(":focus-within") && ((ps.outlineStyle !== "none" && parseFloat(ps.outlineWidth) > 0) || (ps.boxShadow !== "none" && /focus|ring/.test(n.className + "")))) wrapper = true; }
      return { el: sel, text: (e.getAttribute("aria-label") || e.innerText || e.getAttribute("placeholder") || "").trim().replace(/\s+/g, " ").slice(0, 40), outline: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`, shadow: s.boxShadow === "none" ? "none" : s.boxShadow.slice(0, 60), ringed: (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none" || wrapper, focusVisible: e.matches(":focus-visible"), offscreen: rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth, inFrame: e.tagName === "IFRAME" };
    });
    if (!r) continue;
    rows.push(r);
  }
  return { stops: rows.length, unringed: rows.filter((r) => !r.ringed && !r.inFrame), offscreen: rows.filter((r) => r.offscreen).map((r) => r.el + " " + r.text) };
}

let browser = await chromium.launch();
/** HOW-159: how long a click or a wait may take. The default is unchanged; a loaded machine may
 *  raise it. It changes how long a step waits, never what the audit measures. */
const STEP_TIMEOUT = Number(process.env.SHOOT_TIMEOUT_MS) || 3500;

async function withPage(theme, vp, fn) {
  // HOW-159: one chromium serves the whole run, and one crash used to throw away every pass after
  // it. A dead browser is relaunched AND recorded as a failure, so that run can never be the PASS run.
  if (!browser.isConnected()) { failures.push(`browser relaunched before a ${theme} ${vp.width}x${vp.height} pass`); browser = await chromium.launch(); }
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
  await ctx.addInitScript((t) => { try { sessionStorage.setItem("howdah-splash", "1"); for (const k of Object.keys(localStorage)) localStorage.removeItem(k); localStorage.setItem("howdah-theme", t); } catch {} }, theme);
  // HOW-110: nothing may leave 127.0.0.1 — a font, a library, an embed, a CDN fallback. Every
  // request of every page and worker in the context is checked; one off-host is a failed step.
  ctx.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol === "data:" || u.protocol === "blob:") return;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
      offHost.push(r.url());
      failures.push(`off-host request: ${r.url().slice(0, 160)}`);
    }
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(STEP_TIMEOUT);
  page.on("pageerror", (e) => failures.push(`pageerror: ${e.message.slice(0, 200)}`));
  try { await fn(page); }
  catch (e) { if (browser.isConnected()) throw e; failures.push(`${theme} ${vp.width}x${vp.height} pass: the browser died (${String(e.message).split("\n")[0].slice(0, 160)})`); }
  finally { await ctx.close().catch(() => {}); }
}

/** one shot: go, settle, act, capture (+ optional audit) */
function mk(page, theme, suffix = "") {
  const go = async (path) => { await page.goto(BASE + path, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(900); };
  const snap = async (name, opts = {}) => {
    const full = `${theme}-${name}${suffix}`;
    if (only && !full.includes(only)) return;
    await page.waitForTimeout(opts.wait ?? 350);
    await page.screenshot({ path: join(OUT, `${full}.png`) });
    made.push(full);
    if (opts.audit) { try { audits[full] = await page.evaluate(AUDIT); } catch (e) { failures.push(`${full}: audit ${e.message.slice(0, 120)}`); } }
    if (opts.focus) { try { audits[full].focus = await focusAudit(page, opts.focus === true ? 40 : opts.focus); } catch (e) { failures.push(`${full}: focus ${e.message.slice(0, 120)}`); } }
  };
  const step = async (name, fn) => { if (stepRe && !stepRe.test(name)) return; try { await fn(); } catch (e) { if (process.env.STEP_DEBUG) { console.error(`${theme}-${name}${suffix}:\n${e.message}`); await page.screenshot({ path: join(OUT, `FAILED-${theme}-${name}${suffix}.png`) }).catch(() => {}); } failures.push(`${theme}-${name}${suffix}: ${String(e.message).split("\n")[0].slice(0, 220)}`); } };
  // HOW-159: a run shows four tabs (Chat, Plan, Build, Report) and the rest under More, so a pane
  // that is not in the strip is opened from that menu
  const tab = async (name) => {
    // the strip has to be there before it is asked what it holds: `count()` does not wait, and on
    // a slow load "Build" was looked for under More, where it never is
    await page.getByRole("tablist").first().waitFor();
    const inStrip = page.getByRole("tab", { name, exact: true });
    if (await inStrip.count()) return inStrip.first().click();
    await page.locator('[data-slot="tabs-more"]').first().click();
    await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).first().click();
  };
  /** open → shot → Escape → did it close? */
  const dialog = async (name, open) => {
    await step(`dialog-${name}`, async () => {
      await open();
      await page.waitForSelector("dialog[open]", { timeout: 3000 });
      await snap(`dialog-${name}`);
      const role = await page.evaluate(() => document.querySelector("dialog[open]")?.getAttribute("role"));
      const focusInside = await page.evaluate(() => !!document.querySelector("dialog[open]")?.contains(document.activeElement));
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      const closed = (await page.locator("dialog[open]").count()) === 0;
      dialogs.push({ name: `${theme}-dialog-${name}${suffix}`, role, focusInside, closesOnEscape: closed });
      if (!closed) { await page.evaluate(() => document.querySelector("dialog[open]")?.close()); await page.keyboard.press("Escape"); }
    });
  };
  return { go, snap, step, tab, dialog };
}

/** HOW-114: the seed's features (seed.ts section R), by the state each one is in (FCD-3) */
const FEAT = {
  empty: "team-billing-fc0001", bound: "sso-account-linking-fc0002", blocked: "usage-alerts-fc0003",
  unapproved: "invoice-exports-fc0004", corrupt: "audit-trail-fc0005", building: "checkout-redesign-fc0006",
  closed: "legacy-importer-fc0007", scratch: "scratch-pad-fc0008",
  planning: "account-deletion-fc0009", launchLost: "seat-limits-fc0010",
  copilotClean: "status-page-fc0011", copilotGaps: "webhook-retries-fc0012",
  review: "order-tracking-fc0013", reviewLive: "gift-cards-fc0014",
  copilotAsking: "refund-requests-fc0015", copilotStuck: "seat-invites-fc0016",
  copilotSketch: "payment-retries-fc0017", copilotAccept: "dunning-emails-fc0018",
};
/** open a feature on a tab, and wait for its drawing (or the state that stands in for it) */
async function openFeature(page, go, id, tabName) {
  await page.addInitScript(([k, t]) => { try { sessionStorage.setItem(k, t); } catch {} }, [`howdah.feature.${id}.tab`, tabName]);
  await go(`/features/${id}`);
  await page.waitForSelector("[data-screen=feature] [data-slot=feature-canvas] .excalidraw, [data-slot=scene-unreadable], [data-slot=build-empty], [data-slot=review-empty], [data-slot=canvas-failed]", { timeout: 15000 });
  // Excalidraw re-measures hand-written seed text when it loads, which is an edit, and autosave
  // saves it after 2 s idle: shoot the state the page settles in, not the save on the way
  await page.waitForFunction(() => document.querySelector("[data-slot=save-status]")?.getAttribute("data-state") !== "saving", null, { timeout: 6000 }).catch(() => {});
}

/**
 * HOW-110's canvas measurements, moved from the retired /dev/canvas onto the Feature page
 * (HOW-114): single keys staying with the canvas and ⌘K still opening the palette (FC-2), Esc
 * unwinding one step per press (FCD-12), the colour picker with no amber in it and the theme
 * following the viewer's (FCD-8) — on Plan, where the drawing is editable — and the status
 * glyph's drift through a pan and a zoom (FCD-7) on Build, where the glyphs are. A broken
 * promise is a failed step.
 */
async function canvasStep(page, { go, snap, step }, theme, suffix, aud) {
  const key = `${theme}-feature-canvas${suffix}`;
  await step("feature-canvas", async () => {
    const m = (canvas[key] = {});
    const path = `/features/${FEAT.scratch}`;
    await openFeature(page, go, FEAT.scratch, "plan");
    const frame = page.locator("[data-slot=feature-canvas]");
    const fb = await frame.boundingBox();
    const empty = { x: fb.x + fb.width * 0.8, y: fb.y + fb.height * 0.85 };
    const esc = async () => { await page.keyboard.press("Escape"); await page.waitForTimeout(120); return page.evaluate(() => ({ step: document.querySelector("[data-slot=esc-step]")?.textContent, level: document.querySelector("[data-slot=feature-canvas]")?.dataset.escLevel, onFrame: document.activeElement?.getAttribute("data-slot") === "feature-canvas" })); };

    // FC-2: a single key belongs to the canvas; Howdah's "c" (New run) must not fire
    await page.mouse.click(empty.x, empty.y);
    await page.keyboard.press("c");
    await page.waitForTimeout(200);
    m.singleKeyStayed = new URL(page.url()).pathname === path;
    if (!m.singleKeyStayed) { failures.push(`${key}: "c" over the canvas navigated to ${page.url()}`); await openFeature(page, go, FEAT.scratch, "plan"); }
    // …and ⌘K still opens the palette over it
    await page.mouse.click(empty.x, empty.y);
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForTimeout(250);
    m.paletteOverCanvas = await page.evaluate(() => !!document.querySelector("dialog[open][data-slot=command-palette]"));
    if (!m.paletteOverCanvas) failures.push(`${key}: ⌘K over the canvas did not open the palette`);
    await page.keyboard.press("Escape");

    // FCD-12: tool → select → frame, then (popup →) selection → frame, one step per press
    await page.mouse.click(empty.x, empty.y);
    await page.keyboard.press("r");
    m.escTool = [await esc(), await esc()];
    await page.mouse.click(empty.x, empty.y);
    await page.keyboard.press("ControlOrMeta+a"); // select everything: a selection without guessing where a box is drawn
    await page.waitForTimeout(150);
    m.selectedLevel = await page.evaluate(() => document.querySelector("[data-slot=feature-canvas]")?.dataset.escLevel);
    // FCD-8: the stroke picker, with the boxes selected — no yellow, orange or bronze swatch
    await page.getByTitle("Show stroke color picker").click();
    await page.waitForTimeout(300);
    await snap("feature-canvas-colour-picker", { audit: true, wait: 200 });
    m.amberSwatches = await page.evaluate(() => [...document.querySelectorAll(".excalidraw .color-picker__button")].filter((e) => e.getBoundingClientRect().width > 0 && /yellow|orange|bronze|#f08c00|#ffec99/i.test(`${e.getAttribute("title")} ${e.getAttribute("aria-label")}`)).map((e) => e.getAttribute("title")));
    if (m.amberSwatches.length) failures.push(`${key}: amber swatches visible: ${m.amberSwatches.join(", ")}`);
    m.escSelection = [await esc(), await esc(), await esc()];
    const want = ["tool back to select", "focus out to the frame", "popup closed", "selection cleared", "focus out to the frame"];
    const got = [...m.escTool, ...m.escSelection].map((r) => r.step);
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${key}: Esc order ${JSON.stringify(got)}`);
    await snap("feature-canvas-esc-on-frame");

    // FCD-8: the canvas follows the viewer's theme, both ways
    const other = theme === "dark" ? "light" : "dark";
    const themeOf = () => page.evaluate(() => document.querySelector(".excalidraw")?.classList.contains("theme--dark") ? "dark" : "light");
    m.themeAtLoad = await themeOf();
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, other);
    await page.waitForTimeout(300);
    m.themeAfterToggle = await themeOf();
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(300);
    if (m.themeAtLoad !== theme || m.themeAfterToggle !== other || (await themeOf()) !== theme) failures.push(`${key}: canvas theme ${m.themeAtLoad} → ${m.themeAfterToggle}, viewer ${theme} → ${other}`);

    // FCD-7: on Build, the glyph follows its box through a pan and a zoom
    await openFeature(page, go, FEAT.building, "build");
    const bframe = page.locator("[data-slot=feature-canvas]");
    await page.waitForFunction(() => document.querySelector("[data-slot=feature-canvas]")?.dataset.driftMax !== undefined, null, { timeout: 8000 });
    const bb = await bframe.boundingBox();
    await bframe.evaluate((f) => { f.dataset.driftMax = "0"; });
    await page.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.75);
    for (let i = 0; i < 30; i++) { await page.mouse.wheel(-6, -4); await page.waitForTimeout(16); }
    m.driftPanMax = Number(await bframe.getAttribute("data-drift-max"));
    await bframe.evaluate((f) => { f.dataset.driftMax = "0"; });
    await page.keyboard.down("Control");
    for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, i < 10 ? -40 : 60); await page.waitForTimeout(16); }
    await page.keyboard.up("Control");
    await page.waitForTimeout(200);
    m.driftZoomMax = Number(await bframe.getAttribute("data-drift-max"));
    m.zoomAfter = (await page.locator(".excalidraw .reset-zoom-button").textContent().catch(() => ""))?.trim();
    await snap("feature-build-panned-zoomed");
    if (!(m.driftPanMax <= 2 && m.driftZoomMax <= 2)) failures.push(`${key}: overlay drift pan ${m.driftPanMax}px zoom ${m.driftZoomMax}px (over 2px)`);
  });
}

/**
 * HOW-114: the Features list and the Feature page in every in-scope FCD-3 state. `floor` is the
 * 1024×640 pass, where the panel is a drawer (FCD-11): each state is shot with it shut and open.
 */
async function featureSteps(page, { go, snap, step }, aud, floor = false) {
  await step("features-list", async () => { await go("/features"); await snap("features-list", aud); });
  await step("features-list-closed", async () => { await go("/features"); await page.getByRole("button", { name: /Closed/ }).click(); await snap("features-list-closed-open"); });
  await step("features-list-loading", async () => {
    await page.route("**/api/features", async (r) => { await new Promise((ok) => setTimeout(ok, 4000)); await r.continue().catch(() => {}); });
    await page.goto(BASE + "/features", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-slot=features-loading]", { timeout: 3000 });
    await snap("features-list-loading", { wait: 100 });
    await page.unroute("**/api/features");
  });
  await step("features-new-dialog", async () => { await go("/features"); await page.getByRole("button", { name: /^New feature/ }).click(); await page.waitForSelector("dialog[open]"); await snap("features-new-dialog", aud); await page.keyboard.press("Escape"); });
  await step("features-empty", async () => { await page.goto(EMPTY + "/features", { waitUntil: "domcontentloaded" }); await page.waitForTimeout(900); await snap("features-empty-home", aud); });

  const states = [
    ["first-visit", FEAT.empty, ["plan"]],
    ["bound", FEAT.bound, ["plan"]],
    ["approve-blocked", FEAT.blocked, ["plan"]],
    ["unapproved", FEAT.unapproved, ["plan", "build"]],
    ["scene-unreadable", FEAT.corrupt, ["plan"]],
    ["building", FEAT.building, ["build", "plan"]],
    ["closed", FEAT.closed, ["plan"]],
    // HOW-115 (FCD-4, FCD-3): the plan's ask after Approve, and a launch that never started
    ["planning", FEAT.planning, ["build", "plan"]],
    ["launch-lost", FEAT.launchLost, ["build"]],
    // HOW-124 (CP-3): the co-pilot's Picture section with gaps and with none ("first-visit" is its empty state)
    ["copilot-gaps", FEAT.copilotGaps, ["plan"]],
    ["copilot-no-gaps", FEAT.copilotClean, ["plan"]],
    // HOW-126 (CP-1): Question my drawing — the pinned question with one earlier answer, and a
    // co-pilot parked on a ringing failure (its remedy in the panel, never amber on the card)
    ["copilot-asking", FEAT.copilotAsking, ["plan"]],
    ["copilot-stuck", FEAT.copilotStuck, ["plan"]],
    // HOW-131 (CP-8): Show me was answered with a sketch — dashed lavender over the drawing, and
    // the card (in the panel: the question is about the whole picture) offering Accept / Dismiss
    ["copilot-sketch", FEAT.copilotSketch, ["plan"]],
    // HOW-116 (FC-6, FCD-9, S3): Review — every FC-6 state and both lanes; a child still
    // building (provisional marks); and nothing finished yet (FCD-3's empty state)
    ["review", FEAT.review, ["review"]],
    ["review-building", FEAT.reviewLive, ["review"]],
    ["review-empty", FEAT.planning, ["review"]],
  ];
  for (const [name, id, tabs] of states) for (const t of tabs) {
    await step(`feature-${name}-${t}`, async () => {
      await openFeature(page, go, id, t);
      await snap(`feature-${name}-${t}`, { ...aud, wait: 900 });
      if (floor) {
        await page.getByRole("button", { name: "Show the panel" }).click();
        await snap(`feature-${name}-${t}-drawer`, { ...aud, wait: 400 });
      }
    });
  }
  // HOW-115 (FCD-4): select a proposed slice — its boxes' rings turn solid
  await step("feature-planning-slice-selected", async () => {
    await openFeature(page, go, FEAT.planning, "build");
    await page.waitForSelector("[data-slot=proposal-outline]:not([hidden])", { timeout: 8000 });
    // under 1100px of pane the panel is the drawer: open it to reach the slices
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.locator("[data-slice=api-delete]").click();
    await page.waitForSelector("[data-slot=proposal-outline][data-strong]", { timeout: 3000 });
    await snap("feature-planning-slice-selected", { ...aud, wait: 400 });
  });
  // HOW-124: select a gap kind — its shapes are ringed through the overlay; and Approve with gaps
  // asks first, listing them (closed again with Esc: nothing is approved)
  await step("feature-copilot-gap-selected", async () => {
    await openFeature(page, go, FEAT.copilotGaps, "plan");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.locator("[data-slot=copilot-list] [data-kind=arrow-not-linked]").click();
    await page.waitForSelector("[data-slot=gap-outline]:not([hidden])", { timeout: 3000 });
    await snap("feature-copilot-gap-selected", { ...aud, wait: 400 });
  });
  // HOW-126: Earlier questions opened on its one answered exchange (the panel scrolled to it)
  await step("feature-copilot-earlier-open", async () => {
    await openFeature(page, go, FEAT.copilotAsking, "plan");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    const row = page.locator("[data-slot=copilot-exchange] summary").first();
    await row.scrollIntoViewIfNeeded();
    await row.click();
    await snap("feature-copilot-earlier-open", { ...aud, wait: 400 });
  });
  // HOW-131 (CP-9): Pin as decision, opened on the exchange the co-pilot said settled something —
  // the box holds the operator's own answer
  await step("feature-copilot-pin-form", async () => {
    await openFeature(page, go, FEAT.copilotSketch, "plan");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    const row = page.locator("[data-slot=copilot-exchange]", { has: page.locator("[data-slot=copilot-pin]") }).locator("summary");
    await row.scrollIntoViewIfNeeded();
    await row.click();
    await page.locator("[data-slot=copilot-pin]").click();
    await page.waitForSelector("[data-slot=copilot-pin-form] textarea", { timeout: 3000 });
    const typed = await page.locator("[data-slot=copilot-pin-form] textarea").inputValue();
    if (!typed.startsWith("Nothing at first.")) throw new Error(`Pin as decision was not pre-filled with the operator's answer: ${JSON.stringify(typed)}`);
    await page.locator("[data-slot=copilot-pin-confirm]").scrollIntoViewIfNeeded();
    await snap("feature-copilot-pin-form", { ...aud, wait: 400 });
  });
  // HOW-131 (CP-8): the sketch's two controls are reached with Tab and show a ring; the overlay is
  // on screen and the saved drawing has none of it
  await step("feature-copilot-sketch-keys", async () => {
    await openFeature(page, go, FEAT.copilotSketch, "plan");
    await page.waitForSelector("[data-slot=copilot-ghost]:not([hidden])", { timeout: 8000 });
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.locator("[data-slot=copilot-card] [data-slot=copilot-close]").focus();
    const reached = [];
    for (let i = 0; i < 8 && reached.length < 2; i++) {
      await page.keyboard.press("Tab");
      const at = await page.evaluate(() => {
        const a = document.activeElement;
        const s = a ? getComputedStyle(a) : null;
        return { slot: a?.getAttribute("data-slot") ?? "", ring: !!s && s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2 };
      });
      if (at.slot === "copilot-ghost-dismiss" || at.slot === "copilot-ghost-accept") {
        if (!at.ring) throw new Error(`${at.slot} is focused with no visible ring`);
        reached.push(at.slot);
      }
    }
    if (reached.join(",") !== "copilot-ghost-dismiss,copilot-ghost-accept") throw new Error(`Tab reached ${JSON.stringify(reached)}, not Dismiss then Accept`);
    await snap("feature-copilot-sketch-accept-focused", { wait: 300 });
    const saved = await page.evaluate(async (id) => (await (await fetch(`/api/features/${id}/scene`)).json()).elements.map((e) => e.id), FEAT.copilotSketch);
    if (saved.some((id) => id.startsWith("sk-") || id === "g1")) throw new Error("the sketch reached the saved drawing before it was accepted");
  });
  // HOW-131 (CP-8): Accept, once, in the real canvas — ordinary elements, saved by the ordinary
  // save, the arrow bound to both of its boxes, and the overlay gone. Run on one pass only: it
  // changes the feature it is pressed on.
  if (aud.focus && !floor) await step("feature-copilot-sketch-accept", async () => {
    await openFeature(page, go, FEAT.copilotAccept, "plan");
    await page.waitForSelector("[data-slot=copilot-ghost]:not([hidden])", { timeout: 8000 });
    const before = await page.evaluate(async (id) => (await (await fetch(`/api/features/${id}/scene`)).json()).elements.length, FEAT.copilotAccept);
    await page.locator("[data-slot=copilot-ghost-accept]").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-slot=copilot-ghost-block][data-state=accepted]", { timeout: 8000 });
    await page.waitForFunction(() => !document.querySelector("[data-slot=copilot-ghost]"), null, { timeout: 3000 });
    const after = await page.evaluate(async (id) => {
      const scene = await (await fetch(`/api/features/${id}/scene`)).json();
      const view = await (await fetch(`/api/features/${id}`)).json();
      return { elements: scene.elements, ghosts: view.state.ghosts, boxes: view.state.boxes.map((b) => b.slug) };
    }, FEAT.copilotAccept);
    const made = after.elements.filter((e) => e.id.startsWith("sk-"));
    const box = made.find((e) => e.type === "rectangle");
    const arrow = made.find((e) => e.type === "arrow");
    if (!box || !arrow) throw new Error(`Accept saved ${JSON.stringify(made.map((e) => e.type))}, not a box and an arrow (the drawing had ${before} elements, has ${after.elements.length})`);
    if (arrow.startBinding?.elementId !== "b-api" || arrow.endBinding?.elementId !== box.id) throw new Error(`the accepted arrow is not bound to its boxes: ${JSON.stringify([arrow.startBinding, arrow.endBinding])}`);
    // and it ends ON the box it was sketched to — not beside it
    const tip = arrow.points[arrow.points.length - 1];
    const end = { x: arrow.x + tip[0], y: arrow.y + tip[1] };
    if (end.x < box.x - 8 || end.x > box.x + box.width + 8 || end.y < box.y - 8 || end.y > box.y + box.height + 8) throw new Error(`the accepted arrow ends at ${JSON.stringify(end)}, off its box ${JSON.stringify([box.x, box.y, box.width, box.height])}`);
    const api = after.elements.find((e) => e.id === "b-api");
    if (!(api.boundElements ?? []).some((b) => b.id === arrow.id) || !(box.boundElements ?? []).some((b) => b.id === arrow.id)) throw new Error("the accepted arrow is not listed on its boxes, so it would not follow them");
    if (!after.elements.some((e) => e.type === "text" && e.containerId === box.id && /Retry queue/.test(e.text ?? ""))) throw new Error("the accepted box lost its name");
    if (after.ghosts.length !== 1 || after.ghosts[0].decision !== "accepted") throw new Error(`the decision was not logged: ${JSON.stringify(after.ghosts)}`);
    if (after.boxes.length !== 3) throw new Error(`Accept bound something for the operator: ${after.boxes}`);
    await snap("feature-copilot-sketch-accepted", { ...aud, wait: 700 });
  });
  // the 300px column stands beside the Plan panel only from 1350px of pane: shown on a wide window
  if (!floor) await step("feature-copilot-column-wide", async () => {
    await page.setViewportSize({ width: 1728, height: 1000 });
    try {
      for (const [name, id] of [["gaps", FEAT.copilotGaps], ["no-gaps", FEAT.copilotClean], ["empty", FEAT.empty]]) {
        await openFeature(page, go, id, "plan");
        await page.waitForSelector("[data-slot=copilot-column]", { timeout: 3000 });
        if (name === "gaps") await page.locator("[data-slot=copilot-list] [data-kind=arrow-self-loop]").click();
        await snap(`feature-copilot-${name}-1728x1000`, { ...aud, wait: 500 });
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  });
  await step("feature-approve-gaps-confirm", async () => {
    await openFeature(page, go, FEAT.copilotGaps, "plan");
    await page.locator("[data-slot=approve]").click();
    await page.waitForSelector("dialog[open]", { timeout: 3000 });
    await snap("feature-approve-gaps-confirm", { ...aud, wait: 300 });
    await page.keyboard.press("Escape");
  });
  // HOW-116: a Where caption's rule on focus, Present on its second step, and More → Export ADR
  await step("feature-review-caption", async () => {
    await openFeature(page, go, FEAT.review, "review");
    await page.waitForSelector("[data-slot=where-caption]:not([hidden])", { timeout: 8000 });
    await page.waitForTimeout(600);
    await page.locator("[data-slot=where-caption]:not([hidden]) [data-slot=where-caption-button]").first().focus();
    await snap("feature-review-caption-tooltip", { wait: 500 });
  });
  await step("feature-review-present", async () => {
    await openFeature(page, go, FEAT.review, "review");
    await page.waitForSelector("[data-slot=overlay-glyph]", { state: "attached", timeout: 8000 });
    await page.locator("body").click({ position: { x: 2, y: 2 } }).catch(() => {});
    await page.keyboard.press("p");
    await page.waitForSelector("[data-slot=present-line]", { timeout: 4000 });
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector("[data-slot=present-note]", { state: "visible", timeout: 4000 });
    await snap("feature-review-present", { ...aud, wait: 700 });
    // leave by its own control: the audit may leave focus in the canvas, where Esc unwinds the
    // canvas first (FCD-12), and Present's Focus is kept for the session
    await page.getByRole("button", { name: "Leave Present" }).click();
  });
  // HOW-117: the Proof lens — a passed flow with screenshots, a failed one, one not run yet; then
  // a flow's Edit form, and Proof on a feature with no flows (its empty state)
  await step("feature-review-proof", async () => {
    await openFeature(page, go, FEAT.review, "review");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.getByRole("tab", { name: "Proof" }).click();
    await page.waitForSelector("[data-slot=proof-lens]", { timeout: 4000 });
    await snap("feature-review-proof", { ...aud, wait: 400 });
    await page.getByRole("button", { name: /^Edit Get an email/ }).click();
    await page.waitForSelector("[data-slot=flow-form]", { timeout: 3000 });
    await snap("feature-review-proof-edit", { ...aud, wait: 300 });
  });
  // HOW-118: the live QA browser beside a running flow's steps, and a finished flow's screenshots replayed
  await step("feature-review-proof-live", async () => {
    await openFeature(page, go, FEAT.review, "review");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.getByRole("tab", { name: "Proof" }).click();
    const img = page.locator("[data-slot=flow-live] img");
    await img.waitFor({ timeout: 8000 });
    await page.waitForFunction(() => { const i = document.querySelector("[data-slot=flow-live] img"); return !!i && i.naturalWidth > 0; }, null, { timeout: 8000 });
    await page.locator("[data-slot=flow-live]").scrollIntoViewIfNeeded();
    await snap("feature-review-proof-live", { ...aud, wait: 400 });
  });
  await step("feature-review-proof-replay", async () => {
    await openFeature(page, go, FEAT.review, "review");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.getByRole("tab", { name: "Proof" }).click();
    const open = page.getByRole("button", { name: /^Replay screenshots of Get an email/ });
    await open.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-slot=flow-replay]", { timeout: 3000 });
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector("[data-slot=replay-position]")?.textContent === "Step 2 of 2", null, { timeout: 3000 });
    await page.locator("[data-slot=flow-replay]").scrollIntoViewIfNeeded();
    await snap("feature-review-proof-replay", { ...aud, wait: 400 });
  });
  await step("feature-review-proof-empty", async () => {
    await openFeature(page, go, FEAT.reviewLive, "review");
    if (floor) await page.getByRole("button", { name: "Show the panel" }).click();
    await page.getByRole("tab", { name: "Proof" }).click();
    await page.waitForSelector("[data-slot=proof-lens]", { timeout: 4000 });
    await snap("feature-review-proof-empty", { ...aud, wait: 300 });
  });
  await step("feature-review-more", async () => {
    await openFeature(page, go, FEAT.review, "review");
    await page.getByRole("button", { name: "More feature actions" }).click();
    await page.getByRole("menuitem", { name: /Export ADR/ }).waitFor({ timeout: 3000 });
    await snap("feature-review-more", { wait: 300 });
    await page.keyboard.press("Escape");
  });
  // HOW-122: Start a run on the Feature page (disabled before approval, with why), the run's
  // "Part of <feature>" chip, and New run with a feature attached (chip + box checklist) or picked
  await step("feature-start-run-disabled", async () => {
    await openFeature(page, go, FEAT.bound, "plan");
    // the disabled button takes no pointer events (as Approve's); its Tooltip trigger is the span around it
    await page.locator("[data-slot=tooltip-trigger]:has([data-slot=start-run])").hover();
    await snap("feature-start-run-disabled-tooltip", { wait: 600 });
  });
  await step("run-feature-chip", async () => {
    await go("/run/quick-task-mhw1fc01");
    await page.waitForSelector("header [data-slot=run-feature]", { timeout: 8000 });
    await snap("run-feature-chip", aud);
    await page.locator("header [data-slot=run-feature]").focus();
    await snap("run-feature-chip-focused", { wait: 500 });
  });
  await step("new-run-feature", async () => {
    await go(`/new?feature=${FEAT.building}`);
    await page.waitForSelector("[data-slot=launch-feature]", { timeout: 8000 });
    await page.locator("main select").first().selectOption("quick-task");
    await snap("new-run-feature-attached", aud);
  });
  await step("new-run-feature-picker", async () => {
    await go("/new");
    await page.locator("main select").first().selectOption("quick-task");
    await page.waitForSelector("[data-slot=launch-feature-picker]", { timeout: 8000 });
    await snap("new-run-feature-picker", aud);
  });
  // a glyph's tooltip lists every run on the box (FCD-10)
  await step("feature-building-glyph-tooltip", async () => {
    await openFeature(page, go, FEAT.building, "build");
    await page.waitForSelector("[data-slot=box-glyph]", { state: "visible", timeout: 8000 });
    await page.locator("[data-slot=box-glyph][data-status=running]").first().focus();
    await snap("feature-building-glyph-tooltip", { wait: 500 });
  });
  // the canvas chunk is still on its way, and the one that never arrives (FCD-3)
  await step("feature-canvas-loading", async () => {
    await page.route("**/canvas/excalidraw-host.js*", async (r) => { await new Promise((ok) => setTimeout(ok, 5000)); await r.continue().catch(() => {}); });
    await page.goto(BASE + `/features/${FEAT.bound}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-slot=canvas-loading]", { timeout: 4000 });
    await snap("feature-canvas-loading", { wait: 100 });
    await page.unroute("**/canvas/excalidraw-host.js*");
  });
  await step("feature-canvas-failed", async () => {
    await page.route("**/canvas/excalidraw-host.js*", (r) => r.abort());
    await page.goto(BASE + `/features/${FEAT.bound}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-slot=canvas-failed]", { timeout: 6000 });
    await snap("feature-canvas-failed", aud);
    await page.unroute("**/canvas/excalidraw-host.js*");
  });
  // a save the server refused: "Not saved" + Retry, never red (FCD-3)
  const scribble = async () => {
    const f = await page.locator("[data-slot=feature-canvas]").boundingBox();
    // right of Excalidraw's properties panel (which opens on the left once a tool is picked) and
    // above its zoom controls: open canvas at every size shot
    await page.mouse.click(f.x + f.width * 0.6, f.y + f.height * 0.8);
    await page.keyboard.press("r");
    await page.mouse.move(f.x + f.width * 0.6, f.y + f.height * 0.72);
    await page.mouse.down(); await page.mouse.move(f.x + f.width * 0.75, f.y + f.height * 0.82, { steps: 6 }); await page.mouse.up();
  };
  await step("feature-not-saved", async () => {
    await openFeature(page, go, FEAT.scratch, "plan");
    await page.route("**/api/features/*/scene", (r) => (r.request().method() === "PUT" ? r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "the disk is full" }) }) : r.continue()));
    await scribble();
    await page.waitForSelector("[data-slot=save-status][data-state=error]", { timeout: 6000 });
    await snap("feature-not-saved", aud);
    await page.unroute("**/api/features/*/scene");
    await page.keyboard.press("ControlOrMeta+z"); await page.keyboard.press("Escape");
  });
  // a save refused because another tab saved first: the line, Reload and a download (R9)
  await step("feature-stale-save", async () => {
    await openFeature(page, go, FEAT.scratch, "plan");
    // the other tab: save on top of the latest scene through the route, as a second browser tab would
    await page.evaluate(async (id) => {
      const s = await (await fetch(`/api/features/${id}/scene`)).json();
      const els = s.elements.map((e) => (e.type === "text" && e.containerId === "b-db" ? { ...e, version: (e.version ?? 1) + 1, versionNonce: Math.floor(Math.random() * 1e9) } : e));
      await fetch(`/api/features/${id}/scene`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ base_hash: s.scene_hash, elements: els, files: {} }) });
    }, FEAT.scratch);
    await scribble();
    await page.waitForSelector("[data-slot=save-conflict]", { timeout: 6000 });
    // below 1100px the panel is a drawer, and a refused save opens it (FCD-11, R9)
    await snap("feature-stale-save", aud);
    const href = await page.locator("[data-slot=download-copy]").getAttribute("href");
    if (!href?.startsWith("blob:")) failures.push(`feature-stale-save: download href ${href}`);
    await page.getByRole("button", { name: "Reload" }).click();
    await page.waitForSelector("[data-slot=save-status][data-state=saved]", { timeout: 6000 });
  });
}

async function fullPass(theme) {
  const A = theme === "dark"; // audits are taken once, on dark (light adds contrast only)
  await withPage(theme, { width: 1440, height: 900 }, async (page) => {
    const { go, snap, step, tab, dialog } = mk(page, theme);
    const aud = { audit: true, focus: A };

    // ---- top-level screens
    await step("runs-list", async () => { await go("/"); await snap("runs-list", aud); });
    await step("runs-list-scrolled", async () => { await page.evaluate(() => { const s = [...document.querySelectorAll("*")].find((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) ?? document.scrollingElement; s.scrollTop = s.scrollHeight; }); await snap("runs-list-bottom"); });
    await step("runs-row-hover", async () => { await go("/"); await page.locator("a[data-nav-row]").nth(9).hover(); await snap("runs-list-hover-long-name"); });
    // HOW-68: the list's keyboard — J/K move a visible selection, `/` focuses the filter
    await step("runs-list-keyboard", async () => { await go("/"); await page.keyboard.press("j"); await page.keyboard.press("j"); await page.keyboard.press("j"); await snap("runs-list-keyboard-selection"); });
    await step("runs-list-filter", async () => { await go("/"); await page.keyboard.press("/"); await page.keyboard.type("failed"); await snap("runs-list-filtered"); await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("zzzz-nothing"); await snap("runs-list-filter-no-match"); });
    await step("runs-list-about", async () => { await go("/"); await page.getByRole("button", { name: /About this home/ }).click(); await snap("runs-list-about-home"); await page.keyboard.press("Escape"); });
    await step("nav-rail", async () => { await go("/"); await page.getByRole("button", { name: /sidebar/i }).first().click(); await snap("runs-list-nav-collapsed"); await page.getByRole("button", { name: /sidebar/i }).first().click(); });
    await step("attention", async () => { await go("/attention"); await snap("attention-inbox", aud); });
    await step("attention-keyboard", async () => { await go("/attention"); await page.keyboard.press("j"); await page.keyboard.press("j"); await snap("attention-inbox-keyboard-selection"); });
    // HOW-68: every primitive in every state — the page the component layer is judged on. The
    // gallery scrolls inside its own pane, so the viewport is grown to hold all of it for the
    // one full shot, then put back for the layered states (which have to be opened to be seen).
    await step("components-gallery", async () => {
      await go("/dev/components");
      const tall = await page.evaluate(() => { const p = document.querySelector('[data-screen="gallery"] [data-slot="scroll-pane"]'); return p ? p.scrollHeight + 80 : 900; });
      await page.setViewportSize({ width: 1440, height: Math.min(Math.max(tall, 900), 12000) });
      await snap("components-gallery", { audit: true, focus: A ? 120 : false });
      await page.setViewportSize({ width: 1440, height: 900 });
      await go("/dev/components");
      await page.locator('[data-gallery^="Tooltip"]').scrollIntoViewIfNeeded();
      await page.locator('[data-gallery^="Tooltip"]').getByRole("button", { name: /^More/ }).click(); await snap("components-gallery-menu");
      await page.keyboard.press("Escape");
      await page.locator('[data-gallery^="Tooltip"]').getByRole("button", { name: "Popover" }).click(); await snap("components-gallery-popover");
      await page.keyboard.press("Escape");
      await page.locator('[data-gallery^="Truncate"]').scrollIntoViewIfNeeded();
      await page.locator('[data-gallery^="Truncate"] [data-truncated]').first().focus(); await snap("components-gallery-truncate-focused");
      await page.keyboard.press("ControlOrMeta+k"); await page.keyboard.type("go"); await snap("components-gallery-palette");
      await page.keyboard.press("Escape");
      await page.locator("main").click({ position: { x: 400, y: 20 } }); await page.keyboard.press("?"); await snap("components-gallery-shortcut-sheet");
      await page.keyboard.press("Escape");
    });
    await canvasStep(page, { go, snap, step }, theme, "", aud);
    await featureSteps(page, { go, snap, step }, aud);
    await step("not-found", async () => { await go("/no/such/screen"); await snap("not-found", aud); });
    await step("new-run", async () => { await go("/new"); await snap("new-run-empty", aud); });
    await step("new-run-ticket", async () => { await go("/new"); await page.locator("main select").first().selectOption("implement-ticket"); await snap("new-run-implement-ticket", { audit: true }); });
    await step("new-run-advanced", async () => { await go("/new"); await page.locator("main select").first().selectOption("implement-ticket"); await page.getByRole("button", { name: "Advanced options" }).click(); await snap("new-run-advanced-options"); await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.scrollHeight; window.scrollTo(0, document.body.scrollHeight); }); await snap("new-run-advanced-options-bottom"); });
    await step("new-run-draft", async () => { await go("/new"); await page.locator("main select").first().selectOption("draft-graph"); await snap("new-run-draft-graph"); });
    await step("graphs", async () => { await go("/graphs"); await snap("graphs-list", aud); });
    await step("graphs-open", async () => { await go("/graphs"); await page.getByRole("button", { name: "the implement-ticket graph" }).click(); await snap("graphs-implement-ticket-selected", { audit: true, wait: 900 }); });
    await step("graphs-step", async () => { await go("/graphs"); await page.getByRole("button", { name: "the implement-ticket graph" }).click(); await page.waitForTimeout(700); await page.getByRole("button", { name: "implementation.plan", exact: true }).click(); await page.locator("[data-section='This step']").scrollIntoViewIfNeeded(); await snap("graphs-step-selected"); });
    await step("graphs-local", async () => { await go("/graphs"); await page.getByRole("button", { name: "the triage-bug graph" }).click(); await snap("graphs-local-triage-bug-selected", { wait: 900 }); });
    await step("graphs-source", async () => { await go("/graphs"); await page.getByRole("button", { name: "the triage-bug graph" }).click(); await page.waitForTimeout(700); await page.getByRole("button", { name: "Edit the source" }).click(); await page.locator("[data-slot='graph-source']").scrollIntoViewIfNeeded(); await snap("graphs-local-source-editor", { wait: 700 }); });
    await step("graphs-bottom", async () => { await go("/graphs"); await page.getByRole("button", { name: "the triage-bug graph" }).click(); await page.waitForTimeout(700); await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.scrollHeight; window.scrollTo(0, document.body.scrollHeight); }); await snap("graphs-scrolled-bottom"); });

    // ---- builder
    await step("builder-new", async () => { await go("/graphs/new"); await snap("builder-new", aud); });
    await step("builder-existing", async () => { await go("/graphs/triage-bug/build"); await snap("builder-existing-graph-panel", { audit: true }); });
    await step("builder-step", async () => { await page.getByRole("button", { name: /^Edit triage-bug\.fix/ }).click(); await snap("builder-existing-step-selected", aud); });
    await step("builder-step-bottom", async () => { await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.scrollHeight; }); await snap("builder-existing-step-selected-panel-bottom"); });
    await dialog("builder-remove-step", async () => { await page.getByRole("button", { name: /remove|delete/i }).filter({ hasText: /step/i }).first().click(); });
    await step("builder-edge", async () => { await go("/graphs/triage-bug/build"); await page.getByRole("button", { name: /^Route review_verdict/ }).click(); await snap("builder-existing-route-selected"); });
    await step("builder-finish", async () => { await page.getByRole("button", { name: /^Edit cannot-reproduce/ }).click(); await snap("builder-existing-finish-step-selected"); });
    await step("builder-from-run", async () => { await go(`/graphs/new?fromRun=${R.draftReady}`); await snap("builder-from-draft-run"); });
    // HOW-68: a step that blocks the save (its count is red, never amber) and the empty canvas
    await step("builder-problem", async () => { await go("/graphs/new"); await page.getByRole("textbox", { name: /the graph's name/ }).fill("my-review"); await page.getByRole("button", { name: /^Run a command/ }).click(); await snap("builder-new-step-with-a-problem", { audit: true }); });
    await step("builder-empty", async () => { await go("/graphs/new"); for (const t of ["Do the work", "done"]) { await page.getByRole("button", { name: new RegExp(`^Edit ${t}`) }).click(); await page.getByRole("button", { name: "Remove this step" }).click(); if (await page.locator("dialog[open]").count()) await page.getByRole("button", { name: /^Remove the step/ }).click(); } await snap("builder-empty-canvas"); });
    // HOW-68: the whole left-to-right graph in one frame — every wire side-to-side, every caption off the cards
    await step("builder-whole", async () => { await go("/graphs/triage-bug/build"); await page.getByRole("button", { name: "Show the whole graph" }).click(); await snap("builder-existing-whole-graph", { audit: true, wait: 600 }); });
    await step("builder-more", async () => { await go("/graphs/triage-bug/build"); await page.getByRole("button", { name: "More" }).click(); await snap("builder-more-menu"); await page.keyboard.press("Escape"); });

    // ---- prompts / proposals / settings
    await step("prompts", async () => { await go("/prompts"); await snap("prompts-list", aud); });
    await step("prompt-detail", async () => { await go("/prompts/delivery.publish"); await snap("prompts-detail-delivery-publish", { ...aud, wait: 900 }); });
    await step("prompt-detail-bottom", async () => { await go("/prompts/delivery.publish"); await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.scrollHeight; window.scrollTo(0, document.body.scrollHeight); }); await snap("prompts-detail-scrolled-bottom"); });
    await step("prompt-partial", async () => { await go("/prompts/implementation._plan_first"); await snap("prompts-detail-partial", { wait: 900 }); });
    await step("proposals", async () => { await go("/proposals"); await snap("proposals-list-first-selected", { ...aud, wait: 900 }); });
    await step("proposals-pending", async () => {
      const pending = await page.evaluate(async () => (await (await fetch("/api/proposals")).json()).find((p) => p.status === "pending")?.file ?? null);
      if (!pending) { failures.push("no pending proposal in the copy — reject dialog not captured"); return; }
      await go(`/proposals/${encodeURIComponent(pending)}`); await snap("proposals-pending-selected", { audit: true, wait: 900 });
      await dialog("proposal-reject", async () => { await page.getByRole("button", { name: "Reject", exact: true }).click(); });
      // HOW-99: the seeded pending proposal carries a checklist score but no A/B gate, so its
      // accept is held by the eval and the override (with its required reason) is the way in
      await dialog("proposal-accept-over-eval", async () => { await page.getByRole("button", { name: "Accept over the eval…", exact: true }).click(); });
    });
    await step("settings", async () => { await go("/settings"); await snap("settings", aud); });
    // HOW-77: the Harnesses section — codex not logged in, the chain, a tuning override — and the ask before a chain naming it is saved
    await step("settings-harnesses", async () => { await go("/settings"); await page.locator("[data-section='Harnesses']").evaluate((e) => e.scrollIntoView({ block: "start" })); await snap("settings-harnesses", { audit: true, wait: 900 }); await page.locator("[data-slot='harness-chain']").evaluate((e) => e.scrollIntoView({ block: "start" })); await snap("settings-harnesses-chain", { audit: true }); });
    await dialog("settings-harnesses-confirm", async () => { await go("/settings"); await page.getByRole("button", { name: "Move claude down" }).click(); await page.getByRole("button", { name: /^Save/ }).click(); });
    await step("settings-bottom", async () => { await go("/settings"); await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.scrollHeight; window.scrollTo(0, document.body.scrollHeight); }); await snap("settings-scrolled-bottom"); });
    await dialog("settings-remove-workspace", async () => { await go("/settings"); await page.getByRole("button", { name: "remove the notes workspace" }).click(); });
    await step("settings-add", async () => { await go("/settings"); await page.getByRole("button", { name: "Register a local path" }).click(); await page.getByRole("button", { name: "Register", exact: true }).scrollIntoViewIfNeeded(); await snap("settings-register-path-form"); });

    // ---- run detail: every tab for the finished and the needs-input run
    for (const [key, id] of [["run-done", R.done], ["run-needs-input-prose", R.prose]]) {
      await step(`${key}-build`, async () => { await go(`/run/${id}`); await snap(`${key}-build-chat`, { ...aud, wait: 900 }); });
      await step(`${key}-build-top`, async () => { await page.getByRole("button", { name: "Scroll to start" }).click(); await snap(`${key}-build-chat-top`); });
      await step(`${key}-build-expanded`, async () => { await page.getByRole("button", { name: /Expand \d+ tool calls/ }).click(); await snap(`${key}-build-chat-tools-expanded`, { audit: key === "run-done" }); });
      await step(`${key}-plan`, async () => { await tab("Plan"); await snap(`${key}-plan`, aud); });
      await step(`${key}-report`, async () => { await tab("Report"); await snap(`${key}-report`, { audit: true, wait: 1500 }); });
      await step(`${key}-steps`, async () => { await tab("Build"); await snap(`${key}-steps-default`, { audit: true }); });
      await step(`${key}-steps-selected`, async () => {
        await page.getByRole("button", { name: /^implementation\.implement@1/ }).click();
        await snap(`${key}-steps-step-selected-activity`, aud);
        for (const sub of ["Ask", "Prompt & context", "Output"]) { await page.getByRole("tab", { name: sub, exact: true }).click(); await snap(`${key}-steps-step-selected-${sub.toLowerCase().replace(/[^a-z]+/g, "-")}`, { audit: sub !== "Ask", wait: 800 }); }
        await page.getByRole("tab", { name: "Run", exact: true }).click().catch(() => {}); await snap(`${key}-steps-run-scope`);
      });
      await step(`${key}-steps-fullwidth`, async () => { await page.getByRole("tab", { name: "Step", exact: true }).click().catch(() => {}); /* full width exists only while the split is side by side: under 1100px of pane (the Details drawer open at 1440) the detail already replaces the list */ if (await page.getByRole("button", { name: /^Close run details/i }).count()) await page.keyboard.press("ControlOrMeta+i"); await page.getByRole("button", { name: /expand the detail panel/i }).click(); await snap(`${key}-steps-detail-full-width`); await go(`/run/${id}`); });
      await step(`${key}-context`, async () => { await tab("Context"); await snap(`${key}-context`, aud); });
      await step(`${key}-context-selected`, async () => { const row = page.getByRole("button", { name: /^context key implementation_plan/ }).first(); await row.click(); await snap(`${key}-context-key-selected`, { audit: true }); });
      await step(`${key}-logs`, async () => { await tab("Logs"); await snap(`${key}-logs`, aud); });
      await step(`${key}-logs-row`, async () => { await page.locator("main [class*=log] button, main .log-row, main table tr").nth(6).click(); await snap(`${key}-logs-row-selected`); });
      await step(`${key}-graph`, async () => { await tab("Graph"); await snap(`${key}-graph`, { ...aud, wait: 900 }); });
      // HOW-68: the inspector rail is the Details drawer, toggled from the header (or ⌘I). HOW-159: it starts closed.
      await step(`${key}-inspector-hidden`, async () => { await go(`/run/${id}`); if (await page.locator("[data-slot='drawer']").count()) await page.getByRole("button", { name: "Hide details" }).click(); await snap(`${key}-build-details-closed`, { audit: true }); await page.getByRole("button", { name: "Show details" }).click(); await snap(`${key}-details-open`, { audit: true }); });
      await step(`${key}-inspector-bottom`, async () => { await page.evaluate(() => { const p = document.querySelector('[data-slot="drawer"] [data-slot="scroll-pane"]'); if (p) p.scrollTop = p.scrollHeight; }); await snap(`${key}-details-bottom`); });
    }

    // dialogs + toast on the finished run
    await step("done-dialogs", async () => {
      await go(`/run/${R.done}`);
      await page.getByRole("button", { name: "Scroll to start" }).click().catch(() => {});
    });
    await dialog("document-reader-plan", async () => { await page.getByRole("button", { name: "read implementation_plan" }).first().click(); });
    await dialog("evidence-screenshot", async () => { await page.getByRole("button", { name: "open the screenshot of /sign-in-failed" }).first().click(); });
    await step("toast", async () => { await page.getByRole("button", { name: "More run actions" }).click(); await snap("run-done-more-menu", { wait: 250 }); await page.getByRole("menuitem", { name: /Copy resume command/ }).click(); await snap("run-done-toast-copied", { wait: 250 }); });
    await step("toast-error", async () => { await go(`/run/${R.done}`); await page.keyboard.press("o"); await snap("run-done-toast-open-ide", { wait: 500 }); });
    await step("ask-composer", async () => { await go(`/run/${R.done}`); await page.getByPlaceholder("Ask about this run…").fill("Why did the first probe say CHANGES_REQUIRED?"); await snap("run-done-ask-composer-typed"); });

    // ---- every other run state: the default (Build) pane, plus what is particular to it
    const states = [
      ["run-needs-input-long-id-name", R.long], ["run-needs-input-question", R.question], ["run-needs-input-ambiguous-effect", R.effect],
      ["run-needs-input-max-visits-no-reply", R.maxvisits], ["run-needs-input-harness-unauthenticated", R.unauth], ["run-needs-input-stuck", R.stuck],
      ["run-failed", R.failed], ["run-aborted", R.aborted], ["run-harness-dead", R.dead], ["run-live", R.live], ["run-paused", R.paused],
      ["run-plan-feature-awaiting-approval", R.planAwait], ["run-plan-feature-parent-with-children", R.parent], ["run-child-stacked", R.childStacked],
      ["run-implement-slice-awaiting-approval", R.slice], ["run-draft-graph-ready", R.draftReady], ["run-draft-graph-saved", R.draftSaved], ["run-research-done", R.research],
      // HOW-68: one per park kind and status the seed did not produce before
      ["run-parallel-done", R.parallelDone], ["run-parallel-branch-parked", R.parallelParked], ["run-needs-input-turn-timeout", R.timeout], ["run-needs-input-no-progress", R.noProgress],
      ["run-needs-input-repair-stalled", R.repairStalled], ["run-needs-input-stale-base", R.staleBase], ["run-implement-slice-drift", R.drift], ["run-needs-input-gated-acceptance", R.gated],
      ["run-needs-input-permission", R.permission], ["run-needs-input-mcp-elicitation", R.elicitation], ["run-needs-input-soft-stopped", R.softStopped], ["run-queued", R.queued],
      ["run-failed-recoverable", R.failedRecoverable], ["run-evidence-failed", R.evidenceFailed], ["run-stacked-waiting", R.stackedWaiting], ["run-needs-input-context-exhausted", R.contextExhausted],
    ];
    for (const [key, id] of states) {
      await step(key, async () => { await go(`/run/${id}`); await snap(`${key}-build-chat`, { audit: A, focus: A && /question|effect|live|long/.test(key) ? 40 : false, wait: 900 }); });
      await step(`${key}-top`, async () => { if (await page.locator('[data-slot="message-scroller-button"][data-direction="start"][data-active="true"]').count()) { await page.getByRole("button", { name: "Scroll to start" }).click({ timeout: 1500 }); await snap(`${key}-build-chat-top`); } });
    }
    // particular panes
    await step("long-steps", async () => { await go(`/run/${R.long}`); await tab("Build"); await snap("run-needs-input-long-id-name-steps", { audit: true }); await tab("Plan"); await snap("run-needs-input-long-id-name-plan"); await tab("Logs"); await snap("run-needs-input-long-id-name-logs"); });
    await step("question-answer", async () => { await go(`/run/${R.question}`); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap("run-needs-input-question-card", { audit: true }); });
    await step("effect-card", async () => { await go(`/run/${R.effect}`); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap("run-needs-input-ambiguous-effect-card"); });
    await step("prose-card", async () => { await go(`/run/${R.prose}`); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap("run-needs-input-prose-card"); });
    await step("live-plan", async () => { await go(`/run/${R.live}`); await tab("Plan"); await snap("run-live-plan"); await tab("Build"); await snap("run-live-steps"); await tab("Graph"); await snap("run-live-graph", { wait: 900 }); });
    await dialog("run-abort-confirm", async () => { await go(`/run/${R.live}`); await page.getByRole("button", { name: "More run actions" }).click(); await page.getByRole("menuitem", { name: /^Abort/ }).click(); });
    await step("live-controls", async () => { await go(`/run/${R.live}`); await snap("run-live-header-controls", { audit: true }); });
    for (const [key, id] of [["run-plan-feature-awaiting-approval", R.planAwait], ["run-implement-slice-awaiting-approval", R.slice]]) {
      const openApproval = async () => { await go(`/run/${id}`); await tab("Build"); await page.getByRole("button", { name: /approve@2/ }).first().click(); await page.waitForTimeout(300); };
      await step(`${key}-steps-subtabs`, async () => {
        await openApproval();
        for (const t of ["Approval", "Map", "Drift", "Activity", "Prompt & context", "Output"]) {
          const loc = page.getByRole("tab", { name: t, exact: true });
          if (!(await loc.count())) continue;
          await loc.first().click(); await snap(`${key}-steps-approve-${t.toLowerCase().replace(/[^a-z]+/g, "-")}`, { audit: A && /Approval|Map|Drift/.test(t), wait: 900 });
        }
      });
      await step(`${key}-steps-approval-wide`, async () => { await openApproval(); /* full width exists only while the split is side by side: with the Details drawer open at 1440 the pane is under 1100px and the detail already replaces the list */ if (await page.getByRole("button", { name: /^Close run details/i }).count()) await page.keyboard.press("ControlOrMeta+i"); await page.getByRole("button", { name: /expand the detail panel/i }).click(); await snap(`${key}-steps-approval-full-width`, { audit: A }); await page.evaluate(() => { for (const e of document.querySelectorAll("main *")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4 && e.getBoundingClientRect().left < innerWidth * 0.6) e.scrollTop = e.scrollHeight; }); await snap(`${key}-steps-approval-full-width-bottom`); });
      await step(`${key}-steps-approval-pin`, async () => { await openApproval(); await page.getByRole("button", { name: /^pin a comment on/ }).first().click(); await snap(`${key}-steps-approval-pin-comment-open`); });
      await dialog(`${key.replace("run-", "")}-approve-confirm`, async () => { await openApproval(); await page.getByRole("button", { name: "Approve", exact: true }).click(); });
      await dialog(`${key.replace("run-", "")}-send-feedback-confirm`, async () => { await openApproval(); await page.getByRole("button", { name: "Send feedback", exact: true }).click(); });
      await step(`${key}-steps-redesign`, async () => { await openApproval(); await page.getByRole("button", { name: "Redesign", exact: true }).click(); await snap(`${key}-steps-approval-redesign-open`); });
    }
    await step("parent-tabs", async () => { await go(`/run/${R.parent}`); await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4 && e.getBoundingClientRect().left > innerWidth * 0.6) e.scrollTop = e.scrollHeight; }); await snap("run-plan-feature-parent-with-children-inspector-children"); await tab("Plan"); await snap("run-plan-feature-parent-with-children-plan"); await tab("Build"); await snap("run-plan-feature-parent-with-children-steps"); await tab("Graph"); await snap("run-plan-feature-parent-with-children-graph", { wait: 900 }); });
    await step("research-context-doc", async () => { await go(`/run/${R.research}`); await tab("Context"); await page.getByRole("button", { name: /^context key report_summary/ }).first().click(); await snap("run-research-done-context-document", { audit: true }); });
    // ---- HOW-68: what is particular to the added states
    await step("parallel-steps", async () => { await go(`/run/${R.parallelDone}`); await tab("Build"); await snap("run-parallel-done-steps", { audit: true }); await page.getByRole("button", { name: /^review-change\.style@1/ }).click(); await snap("run-parallel-done-steps-branch-selected", { audit: A }); await tab("Graph"); await snap("run-parallel-done-graph", { audit: A, wait: 900 }); await tab("Context"); await snap("run-parallel-done-context"); });
    await step("parallel-parked-steps", async () => { await go(`/run/${R.parallelParked}`); await tab("Build"); await snap("run-parallel-branch-parked-steps", { audit: A }); await tab("Graph"); await snap("run-parallel-branch-parked-graph", { wait: 900 }); });
    await step("parallel-builder", async () => { await go("/graphs/review-change/build"); await snap("builder-parallel-graph", { audit: A }); await page.getByRole("button", { name: /^Edit review-change\.reviews/ }).click(); await snap("builder-parallel-step-selected"); });
    await step("gated-waive", async () => { await go(`/run/${R.gated}`); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap("run-needs-input-gated-acceptance-card", { audit: true }); await page.getByRole("button", { name: /^Waive/ }).first().click(); await snap("run-needs-input-gated-acceptance-waive-open", { audit: A }); });
    await step("gated-plan", async () => { await go(`/run/${R.gated}`); await tab("Plan"); await snap("run-needs-input-gated-acceptance-plan"); });
    await step("drift-pane", async () => { await go(`/run/${R.drift}`); await tab("Build"); await page.getByRole("button", { name: /^map\.drift@1/ }).click(); await page.getByRole("tab", { name: "Drift", exact: true }).click(); await snap("run-implement-slice-drift-pane", { audit: true, wait: 700 }); for (const t of ["Map", "Approval"]) { const loc = page.getByRole("tab", { name: t, exact: true }); if (await loc.count()) { await loc.first().click(); await snap(`run-implement-slice-drift-${t.toLowerCase()}`, { wait: 700 }); } } });
    // ---- HOW-68 final pass: the fold in Steps and in Details, PRs from a summary and in pairs, the harness's verdict on a tool call, a title that wraps
    await step("polled-steps", async () => { await go(`/run/${R.polled}`); await tab("Build"); await snap("run-polled-steps-folded", { audit: true }); await page.locator(".steps [data-fold]").first().click(); await snap("run-polled-steps-fold-open", { audit: true }); });
    await step("polled-details", async () => { await go(`/run/${R.polled}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("run-polled-details-folded", { audit: true }); });
    await step("polled-graph", async () => { await go(`/run/${R.polled}`); await tab("Graph"); await page.waitForSelector(".dag-card"); await snap("run-polled-graph-finished", { ...{ audit: true }, wait: 700 }); });
    await step("pr-from-summary", async () => { await go(`/run/${R.prFromSummary}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("run-pr-known-from-summary", { audit: true }); });
    await step("two-prs", async () => { await go(`/run/${R.twoPrs}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("run-stacked-two-prs", { audit: true }); });
    await step("tool-verdicts", async () => { await go(`/run/${R.toolVerdicts}`); await page.locator(".act-group-head, .act-tool-head").first().waitFor(); await snap("run-tool-verdicts", { audit: true }); await page.locator("main h1").click(); await page.keyboard.press("e"); await snap("run-tool-verdicts-expanded", { ...{ audit: true }, wait: 600 }); });
    await step("graph-long-title", async () => { await go("/graphs"); await page.getByRole("button", { name: "the triage-bug graph" }).click(); await page.waitForSelector(".dag-card"); await snap("graphs-step-title-wraps", { ...{ audit: true }, wait: 700 }); });
    await step("stale-base-card", async () => { await go(`/run/${R.staleBase}`); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap("run-needs-input-stale-base-card", { audit: true }); await tab("Build"); await snap("run-needs-input-stale-base-steps"); });
    for (const [key, id] of [["permission", R.permission], ["mcp-elicitation", R.elicitation], ["soft-stopped", R.softStopped], ["turn-timeout", R.timeout], ["no-progress", R.noProgress], ["repair-stalled", R.repairStalled]])
      await step(`${key}-card`, async () => { await go(`/run/${id}`); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap(`run-needs-input-${key}-card`, { audit: true }); await page.locator("#needs-input details.ask-full > summary").click().catch(() => {}); await snap(`run-needs-input-${key}-card-full-message`); });
    await step("live-steers", async () => { await go(`/run/${R.live}`); await page.locator(".cv-steer").first().scrollIntoViewIfNeeded(); await snap("run-live-steer-delivered", { audit: true }); await page.locator('.cv-steer[data-state="pending"]').first().scrollIntoViewIfNeeded(); await snap("run-live-steer-pending"); await page.getByRole("button", { name: /Steer the agent/ }).click(); await page.getByRole("textbox", { name: "steer the agent" }).fill("Skip the docs for now."); await snap("run-live-steer-composer", { audit: A }); });
    await step("stacked-waiting-steps", async () => { await go(`/run/${R.stackedWaiting}`); await tab("Build"); await snap("run-stacked-waiting-steps"); await tab("Graph"); await snap("run-stacked-waiting-graph", { wait: 900 }); });
    await step("unverified-prompt", async () => { await go(`/run/${R.unverified}`); await tab("Build"); await page.getByRole("button", { name: /^quick-task\.work@1/ }).click(); await page.getByRole("tab", { name: "Prompt & context", exact: true }).click(); await snap("run-prompt-unverified", { audit: true, wait: 900 }); });
    await step("evidence-failed", async () => { await go(`/run/${R.evidenceFailed}`); await page.locator(".ev-strip").first().scrollIntoViewIfNeeded(); await snap("run-evidence-failed-strip", { audit: true }); });
    await step("queued-tabs", async () => { await go(`/run/${R.queued}`); for (const t of ["Plan", "Report", "Build", "Context", "Logs", "Graph"]) { await tab(t); await snap(`run-queued-${t.toLowerCase()}`, { audit: A, wait: 700 }); } });
    await step("failed-recoverable-steps", async () => { await go(`/run/${R.failedRecoverable}`); await tab("Build"); await snap("run-failed-recoverable-steps"); });
    // a Logs fetch that fails: the route is cut for this one step, so the pane's own error state shows
    await step("logs-error", async () => { await page.route("**/api/runs/*/log*", (r) => r.abort()); try { await go(`/run/${R.done}`); await tab("Logs"); await snap("run-done-logs-fetch-error", { audit: true, wait: 1200 }); } finally { await page.unroute("**/api/runs/*/log*"); } });
    await step("proposal-stale", async () => { await go(`/proposals/${encodeURIComponent("ticket.local_review.v3.proposal.md")}`); await snap("proposals-stale-selected", { audit: true, wait: 900 }); });
    await step("proposal-orphaned", async () => { await go(`/proposals/${encodeURIComponent("ticket.triage.v2.proposal.md")}`); await snap("proposals-orphaned-selected", { audit: true, wait: 900 }); });
    await step("graphs-parallel", async () => { await go("/graphs"); await page.getByRole("button", { name: "the review-change graph" }).click(); await snap("graphs-local-parallel-selected", { wait: 900 }); });
    // ---- HOW-68, the operator's first hands-on feedback (STEPS='feedback-') -------------------
    // The read-only graph is a React Flow canvas over a layered layout: as opened (100%), whole,
    // a step's tooltip (hover), the roving step focused from the keyboard, and after a real drag.
    await step("feedback-graph", async () => {
      await go(`/run/${R.done}`); await tab("Graph"); await page.waitForSelector(".dag-card");
      await snap("feedback-run-graph-opened", { audit: true, wait: 600 });
      const pane = await page.locator(".dag-canvas").boundingBox();
      await page.mouse.move(pane.x + pane.width - 40, pane.y + 60); await page.mouse.down(); await page.mouse.move(pane.x + pane.width - 240, pane.y + 200, { steps: 8 }); await page.mouse.up();
      await snap("feedback-run-graph-panned-by-mouse");
      // a FINISHED run has no current step (the final pass): its last step is where the picture opened
      await page.locator(".dag-card").filter({ hasText: "cleanup_merged" }).first().hover(); await snap("feedback-run-graph-step-tooltip", { wait: 600 });
      await page.mouse.move(pane.x + 4, pane.y + 4);
      await page.locator(".dag-card[tabindex='0']").focus(); await page.keyboard.press("Home"); await snap("feedback-run-graph-walked-to-start", { wait: 500 });
      await page.locator(".dag-canvas").focus(); await page.keyboard.press("0"); await snap("feedback-run-graph-whole", { wait: 600 });
    });
    await step("feedback-graph-states", async () => {
      await go(`/run/${R.maxvisits}`); await tab("Graph"); await page.waitForSelector(".dag-card"); await snap("feedback-run-graph-parked-waiting", { wait: 600 });
      await page.locator(".dag-card.clickable").first().focus(); await page.keyboard.press("Enter"); await snap("feedback-run-graph-jump-card");
      await go(`/run/${R.parallelDone}`); await tab("Graph"); await page.waitForSelector(".dag-card"); await snap("feedback-run-graph-parallel", { wait: 600 });
      await go(`/runs/${R.draftReady}/draft`); await page.waitForSelector(".dag-card"); await snap("feedback-draft-review-picture", { audit: true, wait: 600 });
    });
    // every graph in the catalog on the Graphs screen, as opened and whole
    await step("feedback-graphs-all", async () => {
      const names = (await (await page.request.get(BASE + "/api/graphs")).json()).graphs.map((g) => g.name);
      for (const name of names) {
        await go("/graphs"); await page.getByRole("button", { name: `the ${name} graph` }).click(); await page.waitForSelector(".dag-card");
        await snap(`feedback-graphs-${name}`, { wait: 500 });
        await page.getByRole("button", { name: "Show the whole graph" }).click(); await snap(`feedback-graphs-${name}-whole`, { wait: 400 });
      }
    });
    // The plan uses the width its pane has; focus (F) gives the pane the window.
    await step("feedback-plan", async () => {
      await go(`/run/${R.done}`); await tab("Plan"); await snap("feedback-plan", { audit: true });
      await page.setViewportSize({ width: 2000, height: 950 }); await snap("feedback-plan-2000x950", { audit: true });
      await page.keyboard.press("f"); await snap("feedback-plan-2000x950-focus");
      await page.setViewportSize({ width: 1440, height: 900 }); await snap("feedback-plan-focus", { audit: true });
      await tab("Chat"); await snap("feedback-build-focus"); await tab("Report"); await snap("feedback-report-focus", { wait: 800 });
      // focus is remembered for the SESSION: leave it, or every later step would be shot focused
      await page.keyboard.press("Escape"); await snap("feedback-report-after-leaving-focus");
    });
    // Details: the pull request first, the poll folded, and the drawer resized by mouse and keys.
    await step("feedback-details", async () => {
      // R.polled: the paused run's log no longer repeats a poll, so it has no fold to open
      await go(`/run/${R.polled}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("feedback-details-pr-first-poll-folded", { audit: true });
      await page.locator("[data-fold]").click(); await snap("feedback-details-poll-unfolded");
      const sep = page.locator("[data-slot='drawer-resize']"); const box = await sep.boundingBox();
      await page.mouse.move(box.x + 6, box.y + 300); await page.mouse.down(); await page.mouse.move(box.x - 194, box.y + 300, { steps: 8 }); await page.mouse.up();
      await snap("feedback-details-dragged-wider", { audit: true });
      await sep.focus(); await page.keyboard.press("End"); await snap("feedback-details-narrowest-separator-focused");
      await page.keyboard.press("Home"); await snap("feedback-details-widest");
      await page.keyboard.press("Enter");
      await go(`/run/${R.repairStalled}`); await snap("feedback-details-pr-changes-requested");
    });
    // ---- HOW-159: the window's design. The live strip in a header (the seed holds live runs), the
    // stage track on an asking and on a finished run, the dividers in Chat, the More menu, the
    // rail, and the strip switched off in Settings (and back on, so later steps still see it).
    await step("window-strip", async () => { await go("/attention"); await page.waitForSelector('[data-slot="live-strip"]', { timeout: 8000 }); await snap("window-live-strip-needs-you", { audit: true, wait: 900 }); await go("/graphs"); await snap("window-live-strip-graphs", { wait: 900 }); });
    await step("window-track", async () => { await go(`/run/${R.gated}`); await snap("window-stage-track-asking", { audit: true }); await go(`/run/${R.done}`); await snap("window-stage-track-merged", { audit: true }); await go(`/run/${R.failedRecoverable}`); await snap("window-stage-track-failed"); });
    await step("window-dividers", async () => { await go(`/run/${R.done}`); await page.evaluate(() => document.querySelector(".chat-stage")?.scrollIntoView({ block: "start" })); await snap("window-chat-stage-dividers", { audit: true }); });
    await step("window-more", async () => { await go(`/run/${R.done}`); await page.locator('[data-slot="tabs-more"]').first().click(); await snap("window-tabs-more-open"); await page.getByRole("menuitem", { name: /^Logs/ }).first().click(); await snap("window-tabs-more-logs-open", { audit: true }); });
    await step("window-strip-off", async () => {
      await go("/settings"); const box = page.getByRole("checkbox", { name: "Show the live strip in the header" });
      await box.scrollIntoViewIfNeeded(); await snap("window-settings-strip-and-prompt-library", { audit: true });
      await box.uncheck(); await page.waitForTimeout(300);
      if (await page.locator('[data-slot="live-strip"]').count()) throw new Error("the strip is still drawn after it was switched off");
      await snap("window-settings-strip-off"); await box.check();
    });

    // ---- HOW-68: the empty home (the second viewer). Every screen with nothing in it.
    for (const [name, path] of [["runs-list", "/"], ["attention-inbox", "/attention"], ["new-run", "/new"], ["graphs-list", "/graphs"], ["prompts-list", "/prompts"], ["proposals", "/proposals"], ["settings", "/settings"]])
      await step(`empty-${name}`, async () => { await page.goto(EMPTY + path, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(900); await snap(`empty-home-${name}`, { audit: true, focus: A && name === "runs-list" ? 40 : false }); });
    await step("empty-palette", async () => { await page.goto(EMPTY + "/", { waitUntil: "domcontentloaded" }); await page.waitForTimeout(700); await page.keyboard.press("ControlOrMeta+k"); await snap("empty-home-palette"); await page.keyboard.press("Escape"); });

    await step("unknown-run", async () => { await go("/run/does-not-exist"); await snap("run-unknown-id"); });
    // HOW-68: after the launch grace (10s) the skeleton gives way to a real not-found state
    await step("unknown-run-gone", async () => { await go("/run/does-not-exist"); await page.getByText("No run with this id").waitFor({ timeout: 14000 }); await snap("run-unknown-id-not-found", { audit: A }); });

    // ---- draft review
    await step("draft-review", async () => { await go(`/runs/${R.draftReady}/draft`); await snap("draft-review-ready", { ...aud, wait: 900 }); });
    await step("draft-review-saved", async () => { await go(`/runs/${R.draftSaved}/draft`); await snap("draft-review-saved", { wait: 900 }); });
    await step("draft-review-none", async () => { await go(`/runs/${R.done}/draft`); await snap("draft-review-run-without-draft", { wait: 900 }); });
  });
}

/** HOW-68: the floor of the supported range. A parked run must be answerable here, with the drawer open or shut. */
async function floorPass() {
  await withPage("dark", { width: 1024, height: 640 }, async (page) => {
    const { go, snap, step } = mk(page, "dark", "-1024x640");
    const aud = { audit: true };
    for (const [key, id] of [["run-needs-input-long-id-name", R.long], ["run-needs-input-prose", R.prose], ["run-needs-input-question", R.question], ["run-live", R.live], ["run-plan-feature-awaiting-approval", R.planAwait]]) {
      await step(`${key}-floor`, async () => { await go(`/run/${id}`); await snap(`${key}-build-chat`, { ...aud, wait: 900 }); });
      await step(`${key}-floor-ask`, async () => { await go(`/run/${id}`); if (await page.locator("#needs-input").count()) { await page.keyboard.press("a"); await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap(`${key}-ask-in-view`, aud); } });
      await step(`${key}-floor-details`, async () => { await go(`/run/${id}`); await page.getByRole("button", { name: "Show details" }).click(); await snap(`${key}-details-open`, aud); });
    }
  });
}

/** HOW-114: the Feature screens at the 1024×640 floor, in BOTH themes — the panel is a drawer here (FCD-11) */
async function featureFloorPass(theme) {
  await withPage(theme, { width: 1024, height: 640 }, async (page) => {
    const { go, snap, step } = mk(page, theme, "-1024x640");
    await featureSteps(page, { go, snap, step }, { audit: true }, true);
  });
}

async function narrowPass() {
  await withPage("dark", { width: 1024, height: 700 }, async (page) => {
    const { go, snap, step, tab, dialog } = mk(page, "dark", "-1024x700");
    const aud = { audit: true };
    await step("runs-list", async () => { await go("/"); await snap("runs-list", aud); });
    await step("attention", async () => { await go("/attention"); await snap("attention-inbox", aud); });
    await step("components-gallery", async () => { await go("/dev/components"); await snap("components-gallery", aud); });
    await canvasStep(page, { go, snap, step }, "dark", "-1024x700", aud);
    for (const [key, id] of [["run-done", R.done], ["run-needs-input-prose", R.prose], ["run-needs-input-long-id-name", R.long], ["run-needs-input-question", R.question]]) {
      await step(key, async () => { await go(`/run/${id}`); await snap(`${key}-build-chat`, { ...aud, wait: 900 }); });
      for (const t of ["Plan", "Report", "Build", "Context", "Logs", "Graph"]) await step(`${key}-${t}`, async () => { await tab(t); await snap(`${key}-${t.toLowerCase()}`, { ...aud, wait: 700 }); });
      await step(`${key}-steps-selected`, async () => { await go(`/run/${id}`); await tab("Build"); await page.getByRole("button", { name: /^(implementation\.(implement|plan)|quick-task\.work)@1/ }).first().click({ force: true }); await snap(`${key}-steps-step-selected`, aud); });
    }
    // the long, hostile transcript with every tool call open, at the width where it has least room: nothing may clip or spill
    await step("run-long-transcript", async () => { await go(`/run/${R.longTranscript}`); await page.locator("main h1").click(); await page.keyboard.press("e"); await snap("run-long-transcript-expanded", { ...aud, wait: 1200 }); await tab("Logs"); await snap("run-long-transcript-logs", { ...aud, wait: 900 }); });
    for (const [key, id] of [["run-parallel-done", R.parallelDone], ["run-needs-input-gated-acceptance", R.gated], ["run-needs-input-stale-base", R.staleBase], ["run-needs-input-permission", R.permission], ["run-needs-input-mcp-elicitation", R.elicitation], ["run-needs-input-repair-stalled", R.repairStalled], ["run-queued", R.queued], ["run-stacked-waiting", R.stackedWaiting]])
      await step(key, async () => { await go(`/run/${id}`); await snap(`${key}-build-chat`, { ...aud, wait: 900 }); if (await page.locator("#needs-input").count()) { await page.locator("#needs-input").scrollIntoViewIfNeeded(); await snap(`${key}-ask-in-view`, aud); } });
    await step("parallel-steps", async () => { await go(`/run/${R.parallelDone}`); await tab("Build"); await snap("run-parallel-done-steps", aud); });
    // ---- HOW-68 final pass: the fold in Steps and in Details, PRs from a summary and in pairs, the harness's verdict on a tool call, a title that wraps
    await step("floor-polled-steps", async () => { await go(`/run/${R.polled}`); await tab("Build"); await snap("run-polled-steps-folded", aud); await page.locator(".steps [data-fold]").first().click(); await snap("run-polled-steps-fold-open", aud); });
    await step("floor-polled-details", async () => { await go(`/run/${R.polled}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("run-polled-details-folded", aud); });
    await step("floor-polled-graph", async () => { await go(`/run/${R.polled}`); await tab("Graph"); await page.waitForSelector(".dag-card"); await snap("run-polled-graph-finished", { ...aud, wait: 700 }); });
    await step("floor-pr-from-summary", async () => { await go(`/run/${R.prFromSummary}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("run-pr-known-from-summary", aud); });
    await step("floor-two-prs", async () => { await go(`/run/${R.twoPrs}`); if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click(); await snap("run-stacked-two-prs", aud); });
    await step("floor-tool-verdicts", async () => { await go(`/run/${R.toolVerdicts}`); await page.locator(".act-group-head, .act-tool-head").first().waitFor(); await snap("run-tool-verdicts", aud); await page.locator("main h1").click(); await page.keyboard.press("e"); await snap("run-tool-verdicts-expanded", { ...aud, wait: 600 }); });
    await step("floor-graph-long-title", async () => { await go("/graphs"); await page.getByRole("button", { name: "the triage-bug graph" }).click(); await page.waitForSelector(".dag-card"); await snap("graphs-step-title-wraps", { ...aud, wait: 700 }); });

    await step("drift-pane", async () => { await go(`/run/${R.drift}`); await tab("Build"); await page.getByRole("button", { name: /^map\.drift@1/ }).click(); await page.getByRole("tab", { name: "Drift", exact: true }).click(); await snap("run-implement-slice-drift-pane", { ...aud, wait: 700 }); });
    await step("build-to-step-detail", async () => { await go(`/run/${R.done}`); await page.getByRole("button", { name: /^open implementation\.plan@1 in Build/ }).first().click(); await page.getByRole("button", { name: /Back to Build/ }).waitFor({ timeout: 2500 }); await snap("run-done-step-picked-from-build-lands-on-detail", aud); });
    await step("details-to-step-detail", async () => { await go(`/run/${R.done}`); await page.getByRole("button", { name: "Show details" }).click(); await page.getByRole("button", { name: /^open verify\.run@1 in Build/ }).first().click(); await page.getByRole("button", { name: /Back to Build/ }).waitFor({ timeout: 2500 }); await snap("run-done-step-picked-from-details-lands-on-detail", aud); });
    await step("builder-ltr", async () => { await go("/graphs/triage-bug/build"); await page.getByRole("button", { name: "Show the whole graph" }).click(); await snap("builder-existing-whole-graph", { ...aud, wait: 600 }); });
    // HOW-68: the floating layers and the empty states at the narrow width
    await step("layers", async () => {
      await go(`/run/${R.live}`);
      await page.getByRole("button", { name: "More run actions" }).click(); await snap("run-live-more-menu", { wait: 250 });
      await page.getByRole("menuitem", { name: /^Abort/ }).click(); await page.waitForSelector("dialog[open]", { timeout: 3000 }); await snap("dialog-run-abort-confirm", aud);
      await page.keyboard.press("Escape");
      await page.keyboard.press("ControlOrMeta+k"); await page.keyboard.type("go"); await snap("command-palette", aud); await page.keyboard.press("Escape");
      await page.locator("main").click({ position: { x: 300, y: 12 } }); await page.keyboard.press("?"); await snap("shortcut-sheet", aud); await page.keyboard.press("Escape");
      await go(`/run/${R.done}`); await page.getByRole("button", { name: "More run actions" }).click(); await page.getByRole("menuitem", { name: /Copy resume command/ }).click(); await snap("run-done-toast-copied", { wait: 250 });
    });
    for (const [name, path] of [["runs-list", "/"], ["attention-inbox", "/attention"], ["proposals", "/proposals"], ["new-run", "/new"]])
      await step(`empty-${name}`, async () => { await page.goto(EMPTY + path, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(900); await snap(`empty-home-${name}`, aud); });
    await step("unknown-run-gone", async () => { await go("/run/does-not-exist"); await page.getByText("No run with this id").waitFor({ timeout: 14000 }); await snap("run-unknown-id-not-found", aud); });
    // HOW-68: below 1100px the panel is a drawer — closed until something is selected, or opened on the graph
    await step("builder", async () => { await go("/graphs/triage-bug/build"); await snap("builder-existing-graph-panel", aud); await page.getByRole("button", { name: "Graph settings" }).click(); await snap("builder-existing-drawer-graph", aud); await page.keyboard.press("Escape"); await page.getByRole("button", { name: /^Edit triage-bug\.fix/ }).click({ force: true }); await snap("builder-existing-step-selected", aud); await page.keyboard.press("Escape"); await page.getByRole("button", { name: /^Name the next step/ }).click(); await snap("builder-palette-strip-name-popover"); });
    await step("graphs", async () => { await go("/graphs"); await page.getByRole("button", { name: "the implement-ticket graph" }).click(); await snap("graphs-implement-ticket-selected", { ...aud, wait: 900 }); });
    await step("settings", async () => { await go("/settings"); await snap("settings", aud); });
    // HOW-77: the Harnesses section — codex not logged in, the chain, a tuning override — and the ask before a chain naming it is saved
    await step("settings-harnesses", async () => { await go("/settings"); await page.locator("[data-section='Harnesses']").evaluate((e) => e.scrollIntoView({ block: "start" })); await snap("settings-harnesses", { audit: true, wait: 900 }); await page.locator("[data-slot='harness-chain']").evaluate((e) => e.scrollIntoView({ block: "start" })); await snap("settings-harnesses-chain", { audit: true }); });
    await dialog("settings-harnesses-confirm", async () => { await go("/settings"); await page.getByRole("button", { name: "Move claude down" }).click(); await page.getByRole("button", { name: /^Save/ }).click(); });
    await step("new", async () => { await go("/new"); await page.locator("main select").first().selectOption("implement-ticket"); await snap("new-run-implement-ticket", aud); });
    await step("prompts", async () => { await go("/prompts/delivery.publish"); await snap("prompts-detail-delivery-publish", { ...aud, wait: 900 }); });
    await step("proposals", async () => { await go("/proposals"); await snap("proposals-list-first-selected", { ...aud, wait: 900 }); });
    await step("draft", async () => { await go(`/runs/${R.draftReady}/draft`); await snap("draft-review-ready", { ...aud, wait: 900 }); });
    // HOW-68: below 1100px a split screen shows ONE pane — the list, or the detail with Back
    await step("prompts-list", async () => { await go("/prompts"); await snap("prompts-list", aud); });
    await step("proposals-detail", async () => { await go("/proposals"); await page.locator("a[data-nav-row]").first().click(); await snap("proposals-detail", { ...aud, wait: 900 }); });
    await step("graphs-list", async () => { await go("/graphs"); await snap("graphs-list", aud); });
    // HOW-68 feedback at the narrow width: the plan in one column, the graph, the drawer at half the room
    await step("feedback-narrow", async () => {
      await go(`/run/${R.done}`); await tab("Plan"); await snap("feedback-plan", aud);
      await tab("Graph"); await page.waitForSelector(".dag-card"); await snap("feedback-run-graph-opened", { ...aud, wait: 600 });
      await page.keyboard.press("ControlOrMeta+i").catch(() => {}); await page.waitForTimeout(200);
      if (!(await page.locator("[data-slot='drawer']").count())) await page.getByRole("button", { name: "Show details" }).click();
      await page.locator("[data-slot='drawer-resize']").focus(); await page.keyboard.press("Home"); await snap("feedback-details-widest-is-half-the-room", aud);
      await page.keyboard.press("Enter");
    });
    await step("new-run-advanced", async () => { await go("/new"); await page.locator("main select").first().selectOption("implement-ticket"); await page.getByRole("button", { name: "Advanced options" }).click(); await snap("new-run-advanced-options", aud); });
    await step("settings-bottom", async () => { await go("/settings"); await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.scrollHeight; window.scrollTo(0, document.body.scrollHeight); }); await snap("settings-scrolled-bottom"); });
  });
}

/**
 * HOW-148: /panel, the page the menu-bar panel hosts — outside the shell, so it gets a pass of
 * its own, audited in BOTH themes (the other passes audit dark only): the seeded home (a
 * standing ask, its amber dot, four rows), the empty home, and a replay of the seed's last two
 * hours. At 1440x900 (a browser tab) and at 420x640 (about the panel's own size). The context
 * runs with reduced motion, so the field is still.
 */
async function panelPass(theme) {
  for (const [suffix, vp] of [["", { width: 1440, height: 900 }], ["-420x640", { width: 420, height: 640 }]]) {
    await withPage(theme, vp, async (page) => {
      const { go, snap, step } = mk(page, theme, suffix);
      const aud = { audit: true, focus: true };
      await step("panel", async () => {
        await go("/panel");
        await page.waitForSelector("#needs-input", { timeout: 8000 });
        await page.waitForSelector("[data-slot=swarm-field] canvas");
        await snap("panel", { ...aud, wait: 900 });
        // the field is a canvas: prove it was painted, and that the waiting dot is there in words
        const drawn = await page.evaluate(() => {
          const c = document.querySelector("[data-slot=swarm-field] canvas");
          const data = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
          let inked = 0;
          for (let i = 3; i < data.length; i += 4) if (data[i] > 0) inked++;
          return { inked, label: c.getAttribute("aria-label"), rows: document.querySelectorAll("nav[aria-label=Runs] li").length };
        });
        if (drawn.inked < 50) failures.push(`${theme}-panel${suffix}: the field is blank (${drawn.inked} inked pixels)`);
        if (!/waiting on you/.test(drawn.label ?? "")) failures.push(`${theme}-panel${suffix}: field label ${drawn.label}`);
        if (drawn.rows < 1 || drawn.rows > 4) failures.push(`${theme}-panel${suffix}: ${drawn.rows} run rows`);
        await page.evaluate(() => document.querySelector("[data-slot=scroll-pane]")?.scrollTo(0, 1e6));
        await snap("panel-scrolled-bottom", { audit: true });
      });
      await step("panel-empty", async () => { await page.goto(EMPTY + "/panel", { waitUntil: "domcontentloaded" }); await page.getByText("No runs yet").waitFor({ timeout: 8000 }); await snap("panel-empty-home", aud); });
      await step("panel-replay", async () => {
        await go("/panel"); // the read below must be same-origin
        const last = await page.evaluate(async (base) => {
          const runs = await (await fetch(base + "/api/runs")).json();
          return runs.map((r) => r.last_event_at).filter(Boolean).sort().at(-1);
        }, BASE);
        const since = new Date(Date.parse(last) - 2 * 3600_000).toISOString();
        await go(`/panel?replay=${encodeURIComponent(since)}&until=${encodeURIComponent(last)}`);
        await page.getByText(/^Replay at/).waitFor({ timeout: 8000 });
        await snap("panel-replay", { ...aud, wait: 2500 });
        await go("/panel?replay=soon");
        await page.getByRole("alert").waitFor({ timeout: 8000 });
        await snap("panel-replay-refused", { audit: true });
      });
    });
  }
}

const t0 = Date.now();
const prog = setInterval(() => console.error(`… ${made.length} shots, ${failures.length} failures, ${Math.round((Date.now() - t0) / 1000)}s`), 30000);
if (!only || only.startsWith("dark")) await fullPass("dark");
if (!only || only.startsWith("light")) await fullPass("light");
clearInterval(prog);
if (!only || only.includes("1024") || only === "narrow") await narrowPass();
if (!only || only.includes("1024x640") || only === "narrow") await floorPass();
if (!only || only.includes("1024x640") || only === "narrow" || only.includes("feature")) { await featureFloorPass("dark"); await featureFloorPass("light"); }
if (!only || only.includes("panel")) { await panelPass("dark"); await panelPass("light"); }
await browser.close();

const prior = (f, d) => { try { return JSON.parse(readFileSync(join(OUT, f), "utf8")); } catch { return d; } };
const partial = !!(only || stepRe);
writeFileSync(join(OUT, "audit.json"), JSON.stringify(partial ? { ...prior("audit.json", {}), ...audits } : audits, null, 1));
writeFileSync(join(OUT, "canvas.json"), JSON.stringify({ ...(partial ? prior("canvas.json", {}) : {}), ...canvas, offHost: partial ? [...new Set([...(prior("canvas.json", {}).offHost ?? []), ...offHost])] : offHost }, null, 1));
writeFileSync(join(OUT, "dialogs.json"), JSON.stringify(partial ? [...prior("dialogs.json", []).filter((d) => !dialogs.some((x) => x.name === d.name)), ...dialogs] : dialogs, null, 1));
writeFileSync(join(OUT, partial ? "failures-partial.json" : "failures.json"), JSON.stringify(failures, null, 1));
if (!partial) writeFileSync(join(OUT, "index.txt"), made.join("\n") + "\n");
console.log(`${made.length} screenshots → ${OUT}`);
console.log("dialogs:", JSON.stringify(dialogs.map((d) => [d.name, d.role, d.closesOnEscape])));
console.log(`${failures.length} step failures:`); for (const f of failures) console.log("  " + f);
