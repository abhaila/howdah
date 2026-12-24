/**
 * HOW-148: the swarm engine. Run summaries (HOW-146's `stage` and `ending`), a clock and the
 * dials go in; a frame comes out. It is PURE on purpose — no DOM, no `Date.now`, no
 * `Math.random` — so the picture the menu-bar panel shows is a function the tests can call,
 * and `field.tsx` is left with nothing to decide but pixels.
 *
 * Two functions:
 *
 *   advance(prev, runs, now)  records FACTS with their timestamps: which lane a run has, when
 *                             it began asking, when it ended, where each eased value was
 *                             heading from. Called when the data changes, not per frame.
 *   frame(state, now)         reads those facts at a time. Every transition is evaluated
 *                             analytically from its start, so a frame is a function of
 *                             (state, now) and two calls with equal inputs are equal.
 *
 * Even a particle's drift is analytic: its lane's speed is an eased value, and the distance
 * travelled is that easing's closed-form integral (`travelAt`), checkpointed whenever the speed
 * is given a new target. A per-frame accumulator would have made the frame depend on how often
 * it was asked.
 *
 * The picture (ticket): one thin lane per run, particles with streak trails flowing toward the
 * run's head, which stands in the column of its stage. A run that starts waiting on the
 * operator stops, swells, turns `--attention` and breathes, and every other lane dims and
 * slows. `merged` runs into done, bursts, and STAYS (HOW-161): a run that landed in the last
 * `landedHours` is a small still dot in the done column — no drift, trail, breath or particles —
 * whose strength is a pure function of its age (`landedStrength`), full when it lands and faint
 * at the end of the window, then gone. A run first seen already merged is that dot at once, with
 * no burst. Only the newest `landedDots` are drawn, `Frame.landed` counts them all, and they never
 * count toward `maxDots`. The merge time is the server's (`landed_at`); the wall clock is the
 * caller's (`EngineOpts.wallNow`), never read here. `finished` settles; `closed`/`aborted` fade;
 * `failed` stops in its status colour and stays, and rejoins with the lane glide if it comes
 * back. Above `maxDots` the running, queued and waiting lanes are ONE cluster dot with a count;
 * a needs-input run is never merged, and neither is a failed one. Under reduced motion nothing
 * drifts, there are no trails, bursts or breath, and every change is a fade: the dot dips
 * through transparent and its position, size and colour switch at the midpoint.
 *
 * Colours are token NAMES (`--attention`, `--status-running`); the field resolves them. The
 * numbers are web/public/motion/swarm.json's, imported as the defaults so there is one source.
 *
 * Only TYPES are imported from the server's modules (as app/status.tsx does): a value import of
 * web/swarm.ts would pull the read model into the browser bundle.
 */
import type { RunStatus } from "../../derive";
import type { Ending, Stage } from "../../swarm";
import defaults from "../../public/motion/swarm.json";

export type Dials = typeof defaults;
export const DEFAULT_DIALS: Dials = defaults;

/** Dials from anything: each key falls back to its default unless it is a finite number > 0. Never throws. */
export function parseDials(raw: unknown): Dials {
  const out: Dials = { ...defaults };
  if (typeof raw !== "object" || raw === null) return out;
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(defaults) as Array<keyof Dials>) {
    const v = given[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[key] = v;
  }
  return out;
}

/** what the engine needs of a run: a RunSummary, or a replayed state, has all four (and `landed_at` once merged) */
export interface SwarmRun { id: string; status: RunStatus; stage: Stage; ending: Ending | null; landed_at?: string | null }

/** `wallNow` (HOW-161): the epoch ms the engine time `now` of an `advance` stands for — the caller's clock */
export interface EngineOpts { reducedMotion: boolean; wallNow: number }
type MotionOpts = Pick<EngineOpts, "reducedMotion">;

const HOUR_MS = 3_600_000;
/**
 * HOW-161: how strongly a landed dot is drawn, from its age alone: 1 when it lands, falling in a
 * straight line to `landedFaint` at `landedHours`, and null (gone) from then on. A negative age
 * (a clock a little behind the server's) is a dot that has just landed.
 */
export function landedStrength(ageMs: number, dials: Dials): number | null {
  const window = dials.landedHours * HOUR_MS;
  const age = Math.max(0, ageMs);
  if (age >= window) return null;
  return 1 - (1 - dials.landedFaint) * (age / window);
}

const STAGE_INDEX: Record<Stage, number> = { plan: 0, build: 1, review: 2, publish: 3, done: 4 };
export const STAGES = (Object.keys(STAGE_INDEX) as Stage[]).sort((a, b) => STAGE_INDEX[a] - STAGE_INDEX[b]);
const stageX = (stage: Stage): number => (STAGE_INDEX[stage] + 0.5) / STAGES.length;

export const ATTENTION = "--attention";
export const CLUSTER_ID = "~cluster";
const CLUSTER_COLOUR = "--status-running";
/** the statuses a cluster may swallow (ticket: running, queued and waiting — never needs-input) */
const MERGEABLE: ReadonlySet<RunStatus> = new Set<RunStatus>(["running", "queued", "waiting"]);

// ---- eased values -----------------------------------------------------------------------

type Ease = "smooth" | "spring" | "glide" | "linear";
/** `v0` (glide only): the velocity, in units per ms, the value had when it was given this target */
interface Tween { from: number; to: number; at: number; dur: number; ease: Ease; v0?: number }
interface ColourTween { from: string; to: string; at: number; dur: number }

const clamp01 = (u: number): number => (u < 0 ? 0 : u > 1 ? 1 : u);
const smooth = (u: number): number => u * u * (3 - 2 * u);
/** a critically damped spring's step response, scaled to arrive by u = 1 */
const spring = (u: number): number => (u >= 1 ? 1 : 1 - Math.exp(-6.6 * u) * (1 + 6.6 * u));
const progress = (t: { at: number; dur: number }, now: number): number => (t.dur <= 0 ? 1 : clamp01((now - t.at) / t.dur));
const still = (v: number, now: number): Tween => ({ from: v, to: v, at: now, dur: 0, ease: "linear" });

/** the value now. Under reduced motion a value does not travel: it switches at the midpoint. */
function valueOf(t: Tween, now: number, step = false): number {
  const u = progress(t, now);
  if (step) return u < 0.5 ? t.from : t.to;
  if (t.ease === "glide") {
    // a cubic Hermite from (from, v0) to (to, at rest): it leaves at the speed it already had
    // and arrives exactly at `dur`, so a move interrupted by the next change never jerks
    const v = (t.v0 ?? 0) * t.dur;
    return t.from + (t.to - t.from) * (3 * u * u - 2 * u * u * u) + v * (u - 2 * u * u + u * u * u);
  }
  const e = t.ease === "smooth" ? smooth(u) : t.ease === "spring" ? spring(u) : u;
  return t.from + (t.to - t.from) * e;
}

/** how fast the value is moving now, in units per ms (0 once it has arrived) */
function velocityOf(t: Tween, now: number): number {
  const u = progress(t, now);
  if (u <= 0 || u >= 1 || t.dur <= 0) return 0;
  const dt = Math.min(4, now - t.at);
  return dt <= 0 ? 0 : (valueOf(t, now) - valueOf(t, now - dt)) / dt;
}

function retarget(t: Tween, to: number, now: number, dur: number, ease: Ease, step = false): Tween {
  if (t.to === to) return t;
  return { from: valueOf(t, now, step), to, at: now, dur, ease, v0: ease === "glide" && !step ? velocityOf(t, now) : 0 };
}

function recolour(t: ColourTween, to: string, now: number, dur: number): ColourTween {
  if (t.to === to) return t;
  return { from: progress(t, now) >= 0.5 ? t.to : t.from, to, at: now, dur };
}

/** 1 → 0 → 1 across a change in progress: the reduced-motion cross-fade */
const dip = (t: { at: number; dur: number }, changed: boolean, now: number): number => {
  if (!changed) return 1;
  const u = progress(t, now);
  return u >= 1 ? 1 : Math.abs(1 - 2 * u);
};

// ---- state ------------------------------------------------------------------------------

interface Lane {
  id: string;
  status: RunStatus;
  stage: Stage;
  ending: Ending | null;
  /** how many runs this dot stands for: 1, or a cluster's members */
  count: number;
  /** inside the cluster: tracked, not drawn */
  clustered: boolean;
  /** when it appeared (fades in), or -Infinity for a lane there from the first frame */
  bornAt: number;
  /** when it began to leave (an ending other than failed, or its run vanished), else null */
  leftAt: number | null;
  /** its run is no longer in the input at all */
  lost: boolean;
  /** it was failed and came back in the latest fold: its values ease with the lane spring */
  rejoin: boolean;
  /** when it began asking, for the breath's phase */
  askedAt: number | null;
  x: Tween;
  y: Tween;
  alpha: Tween;
  scale: Tween;
  speed: Tween;
  colour: ColourTween;
  /** distance drifted (in lane lengths) at `speed.at` */
  travel: number;
  /** HOW-161: epoch ms its run merged, while it is a landed dot; else null */
  landed: number | null;
  /** engine time it becomes the settled dot (its glide into done is over) */
  settleAt: number | null;
  /** engine time its burst starts; null when it arrived settled, with no burst */
  burstAt: number | null;
  /** its row in the done column, 0..landedDots-1; -1 when it is not drawn (or not landed) */
  slot: number;
}

/** `wallAt`: the epoch ms `at` stood for, so a frame reads wall time as `wallAt + (now - at)` */
export interface EngineState { at: number; wallAt: number; lanes: Lane[]; attention: boolean }

const asking = (l: Pick<Lane, "status" | "ending">): boolean => l.status === "needs-input" && l.ending === null;
const failed = (l: Pick<Lane, "ending">): boolean => l.ending === "failed";

function baseColour(l: Pick<Lane, "status" | "ending" | "id">): string {
  if (l.id === CLUSTER_ID) return CLUSTER_COLOUR;
  if (asking(l)) return ATTENTION;
  if (l.ending === "merged" || l.ending === "finished") return "--status-done";
  // a needs-input run that also ended is not asking: it is drawn as what it ended as
  return l.status === "needs-input" ? "--status-waiting" : `--status-${l.status}`;
}

type Leave = "settle" | "fade";
function leaveKind(l: Lane, o: MotionOpts): Leave | null {
  if (l.leftAt === null) return null;
  if (o.reducedMotion || l.lost) return "fade";
  // a merged run no longer leaves with a burst: it lands (HOW-161); one that leaves anyway fades
  return l.ending === "finished" ? "settle" : "fade";
}

/** when the leaving fade starts and how long it takes */
function leaveWindow(l: Lane, d: Dials, o: MotionOpts): { from: number; dur: number } | null {
  const kind = leaveKind(l, o);
  if (kind === null || l.leftAt === null) return null;
  if (kind === "settle") return { from: l.leftAt + d.laneSpringMs + d.settleMs, dur: d.fadeMs };
  return { from: l.leftAt, dur: d.fadeMs };
}

const goneAt = (l: Lane, d: Dials, o: MotionOpts): number => {
  const w = leaveWindow(l, d, o);
  return w === null ? Infinity : w.from + w.dur;
};

/** ∫ of the lane's speed from `speed.at` to now, in ms-at-full-speed (smoothstep's closed form) */
function travelAt(l: Lane, now: number, d: Dials): number {
  const s = l.speed;
  const dt = Math.max(0, now - s.at);
  const u = s.dur <= 0 ? 1 : clamp01(dt / s.dur);
  const eased = s.dur * (u * u * u - (u * u * u * u) / 2); // ∫ smoothstep
  const after = Math.max(0, dt - s.dur);
  return l.travel + d.driftSpeed * (s.from * dt + (s.to - s.from) * (eased + after));
}

function newLane(run: SwarmRun, now: number, bornAt: number): Lane {
  const colour = baseColour({ ...run });
  return {
    ...run, count: 1, clustered: false, bornAt, leftAt: null, lost: false, rejoin: false,
    askedAt: asking(run) ? now : null,
    x: still(stageX(run.stage), now), y: still(0.5, now), alpha: still(1, now), scale: still(1, now),
    speed: { ...still(asking(run) || failed(run) ? 0 : 1, now), ease: "smooth" },
    colour: { from: colour, to: colour, at: now, dur: 0 },
    travel: 0,
    landed: null, settleAt: null, burstAt: null, slot: -1,
  };
}

/** epoch ms a merged run landed: the server's `landed_at`, or `wallNow` when it says none */
function landedMs(run: SwarmRun, wallNow: number): number {
  const t = run.landed_at ? Date.parse(run.landed_at) : NaN;
  return Number.isFinite(t) ? t : wallNow;
}
const slotY = (slot: number, d: Dials): number => (slot + 0.5) / Math.max(1, Math.round(d.landedDots));

/**
 * Fold the current runs into the state. Order is stable: a lane keeps its place, a new run is
 * appended. A run first seen already ended (other than failed) left before we were looking and
 * gets no lane — unless it merged inside the landed window, which makes it a settled landed dot.
 */
export function advance(prev: EngineState | null, runs: readonly SwarmRun[], now: number, dials: Dials, opts: EngineOpts): EngineState {
  const rm = opts.reducedMotion;
  const wallNow = opts.wallNow;
  const inWindow = (landed: number): boolean => landedStrength(wallNow - landed, dials) !== null;
  const seen = new Map(runs.map((r) => [r.id, r]));
  const lanes: Lane[] = [];
  /** lanes that began landing in this fold: their glide into done is set below */
  const landing = new Set<string>();
  let cluster: Lane | null = null;

  for (const old of prev?.lanes ?? []) {
    if (goneAt(old, dials, opts) <= now) continue;
    if (old.id === CLUSTER_ID) { cluster = { ...old, rejoin: false }; continue; }
    const run = seen.get(old.id);
    seen.delete(old.id);
    // a landed dot whose day is over is dropped, whatever the input says
    if (old.landed !== null && !inWindow(old.landed)) continue;
    if (!run) { lanes.push({ ...old, rejoin: false, lost: true, leftAt: old.leftAt ?? now }); continue; }
    const lane: Lane = { ...old, status: run.status, stage: run.stage, ending: run.ending, lost: false, rejoin: failed(old) && run.ending === null };
    if (run.ending === "merged") {
      if (old.landed === null) {
        const landed = landedMs(run, wallNow);
        if (inWindow(landed)) {
          lane.landed = landed;
          lane.settleAt = now + (rm ? dials.laneSpringMs / 2 : dials.laneSpringMs);
          lane.burstAt = rm ? null : lane.settleAt;
          lane.leftAt = null;
          landing.add(lane.id);
        } else lane.leftAt = old.leftAt !== null && !old.lost ? old.leftAt : now;
      } else lane.leftAt = null;
      lane.askedAt = null;
      lanes.push(lane);
      continue;
    }
    if (old.landed !== null) Object.assign(lane, { landed: null, settleAt: null, burstAt: null, slot: -1 });
    const leaves = run.ending !== null && run.ending !== "failed";
    lane.leftAt = leaves ? (old.leftAt !== null && !old.lost ? old.leftAt : now) : null;
    lane.askedAt = asking(lane) ? old.askedAt ?? now : null;
    lanes.push(lane);
  }
  for (const run of seen.values()) {
    if (run.ending === "merged") {
      const landed = landedMs(run, wallNow);
      if (!inWindow(landed)) continue;
      const lane = newLane(run, now, prev === null ? -Infinity : now);
      lanes.push({ ...lane, landed, settleAt: now, burstAt: null, speed: { ...still(0, now), ease: "smooth" }, scale: still(dials.landedScale, now) });
      continue;
    }
    if (run.ending !== null && run.ending !== "failed") continue;
    lanes.push(newLane(run, now, prev === null ? -Infinity : now));
  }

  // the done column's rows: the newest `landedDots` landed lanes are drawn; a lane keeps its row
  // while it is drawn, and a newcomer takes the lowest free one (the oldest gives its row up)
  const slots = Math.max(1, Math.round(dials.landedDots));
  const landedLanes = lanes.filter((l) => l.landed !== null).sort((a, b) => b.landed! - a.landed! || (a.id < b.id ? -1 : 1));
  const drawn = new Set(landedLanes.slice(0, slots).map((l) => l.id));
  const taken = new Set<number>();
  for (let i = 0; i < lanes.length; i++) {
    const l = lanes[i]!;
    if (l.landed === null) continue;
    const keep = drawn.has(l.id) && l.slot >= 0 && l.slot < slots && !taken.has(l.slot);
    if (keep) taken.add(l.slot);
    else if (l.slot !== -1) lanes[i] = { ...l, slot: -1 };
  }
  for (const id of drawn) {
    const i = lanes.findIndex((l) => l.id === id);
    const l = lanes[i]!;
    if (l.slot >= 0) continue;
    let slot = 0;
    while (taken.has(slot)) slot++;
    taken.add(slot);
    const y = slotY(slot, dials);
    if (landing.has(l.id)) lanes[i] = { ...l, slot, y: retarget(l.y, y, now, dials.laneSpringMs, "glide", rm) };
    else if (prev === null || l.bornAt === now) lanes[i] = { ...l, slot, y: still(y, now) };
    // a dot coming back into the drawn rows starts in its row, fading in; nothing to ease from
    else lanes[i] = { ...l, slot, y: still(y, now), bornAt: now };
  }

  const attention = lanes.some((l) => asking(l) && l.leftAt === null);

  // the cluster: only when there are more lanes than dots, and only the calm ones
  const mergeable = (l: Lane): boolean => l.ending === null && l.leftAt === null && MERGEABLE.has(l.status);
  // a landed dot is not a lane in flight: it never counts toward maxDots (HOW-161)
  const members = lanes.filter((l) => l.landed === null).length > dials.maxDots ? lanes.filter(mergeable) : [];
  const merge = members.length >= 2;
  const inCluster = new Set(merge ? members.map((m) => m.id) : []);
  for (let i = 0; i < lanes.length; i++) {
    const l = lanes[i]!;
    const was = l.clustered;
    const is = inCluster.has(l.id);
    if (was === is) continue;
    // a lane coming out of the cluster starts where it belongs, fading in; nothing to ease from
    lanes[i] = is ? { ...l, clustered: true } : { ...newLane(l, now, now), clustered: false };
  }
  if (merge) {
    const x = members.reduce((sum, m) => sum + stageX(m.stage), 0) / members.length;
    if (cluster === null) {
      cluster = {
        ...newLane({ id: CLUSTER_ID, status: "running", stage: "build", ending: null }, now, prev === null ? -Infinity : now),
        x: still(x, now), scale: still(dials.clusterScale, now),
      };
    }
    cluster = { ...cluster, count: members.length, x: retarget(cluster.x, x, now, dials.laneSpringMs, "glide", rm) };
  } else cluster = null;

  // the dots that are drawn, in lane order; the cluster stands where its first member stood
  const shown: Lane[] = [];
  let placed = false;
  for (const l of lanes) {
    if (l.landed !== null) continue; // placed in the done column above, never in the lane rows
    if (!l.clustered) { shown.push(l); continue; }
    if (cluster && !placed) { shown.push(cluster); placed = true; }
  }

  const fresh = (l: Lane): boolean => l.bornAt === now || prev === null;
  shown.forEach((old, index) => {
    const l = old;
    const y = (index + 0.5) / shown.length;
    const isAsking = asking(l) && l.leftAt === null;
    const stopped = isAsking || failed(l);
    // a failed run coming back rejoins with the ordinary lane glide, not the attention ease
    const dur = l.rejoin ? dials.laneSpringMs : dials.attentionMs;
    const speedTo = stopped ? 0 : attention ? dials.dimSpeed : 1;
    if (l.speed.to !== speedTo) {
      l.travel = travelAt(l, now, dials);
      l.speed = { from: valueOf(l.speed, now), to: speedTo, at: now, dur, ease: "smooth" };
    }
    if (fresh(l)) {
      l.y = still(y, now);
      l.alpha = still(attention && !isAsking ? dials.dimAlpha : 1, now);
      l.scale = still(isAsking ? dials.attentionScale : l.id === CLUSTER_ID ? dials.clusterScale : 1, now);
      l.speed = { ...still(speedTo, now), ease: "smooth" };
      return;
    }
    l.x = l.id === CLUSTER_ID ? l.x : retarget(l.x, stageX(l.stage), now, dials.laneSpringMs, "glide", rm);
    l.y = retarget(l.y, y, now, dials.laneSpringMs, "glide", rm);
    l.alpha = retarget(l.alpha, attention && !isAsking ? dials.dimAlpha : 1, now, dials.attentionMs, rm ? "linear" : "smooth");
    l.scale = retarget(l.scale, isAsking ? dials.attentionScale : l.id === CLUSTER_ID ? dials.clusterScale : 1, now, dials.attentionMs, "smooth", rm);
    l.colour = recolour(l.colour, baseColour(l), now, dur);
  });

  // landed dots: dimmed like every other dot while some run asks; nothing else of theirs moves
  // once they settle. One that began landing in this fold glides into done (its row is set above).
  for (const l of lanes) {
    if (l.landed === null) continue;
    const alphaTo = attention ? dials.dimAlpha : 1;
    if (prev === null || (l.bornAt === now && !landing.has(l.id))) { l.alpha = still(alphaTo, now); continue; }
    l.alpha = retarget(l.alpha, alphaTo, now, dials.attentionMs, rm ? "linear" : "smooth");
    if (!landing.has(l.id)) continue;
    l.x = retarget(l.x, stageX("done"), now, dials.laneSpringMs, "glide", rm);
    l.scale = retarget(l.scale, dials.landedScale, now, dials.laneSpringMs, "smooth", rm);
    l.colour = recolour(l.colour, baseColour(l), now, dials.laneSpringMs);
  }

  // the cluster is kept where it is drawn — before its first member — so a frame's dots come
  // out in lane order
  const first = cluster ? lanes.findIndex((l) => l.clustered) : -1;
  return { at: now, wallAt: opts.wallNow, lanes: cluster && first >= 0 ? [...lanes.slice(0, first), cluster, ...lanes.slice(first)] : lanes, attention };
}

// ---- the frame --------------------------------------------------------------------------

export interface FrameParticle {
  /** the streak's leading end */
  x: number;
  /** its trailing end (≤ x); equal to x when the lane is still */
  tail: number;
}

export interface FrameDot {
  id: string;
  /** `landed` (HOW-161): a run that merged today, settled in done — still, small, no particles */
  kind: "run" | "cluster" | "landed";
  /** runs this dot stands for */
  count: number;
  /** unit coordinates: 0..1 across the five columns, 0..1 down the lanes */
  x: number;
  y: number;
  scale: number;
  alpha: number;
  /** 1 = full drift, 0 = stopped */
  speed: number;
  /** the token the dot is (or is turning) — `--attention` once it is more amber than not */
  colour: string;
  /** the token it is turning from, and how far along (1 = wholly `colourTo`) */
  colourFrom: string;
  colourTo: string;
  colourMix: number;
  breathing: boolean;
  /** -1..1, the breath's phase; 0 when not breathing */
  breath: number;
  particles: FrameParticle[];
}

export interface FrameBurst { id: string; x: number; y: number; progress: number; rays: number; colour: string }

export interface Frame {
  columns: Array<{ stage: Stage; x: number }>;
  dots: FrameDot[];
  bursts: FrameBurst[];
  /** some run is waiting on the operator, so the others are dimmed */
  dimmed: boolean;
  /** something is still changing: draw again (the field's reduced-motion loop stops on false) */
  moving: boolean;
  /** HOW-161: runs that landed inside the window at this moment, drawn or not */
  landed: number;
}

/** FNV-1a → [0, 1): a particle's phase from its run's id, so no frame needs a random number */
function phase(id: string, k: number): number {
  let h = 2166136261;
  const s = `${id}#${k}`;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}

const COLUMNS = STAGES.map((stage) => ({ stage, x: stageX(stage) }));

export function frame(state: EngineState, now: number, dials: Dials, opts: MotionOpts): Frame {
  const rm = opts.reducedMotion;
  const dots: FrameDot[] = [];
  const bursts: FrameBurst[] = [];
  let moving = false;
  let landedCount = 0;
  const wall = state.wallAt + (now - state.at);

  for (const l of state.lanes) {
    if (l.clustered) continue;
    const gone = goneAt(l, dials, opts);
    if (gone <= now) continue;
    // a landed dot: its strength is its age's, it is past its day once that says null
    const strength = l.landed === null ? 1 : landedStrength(wall - l.landed, dials);
    if (strength === null) continue;
    if (l.landed !== null && !l.lost) landedCount++;
    if (l.landed !== null && l.slot < 0) continue;
    const settled = l.landed !== null && l.settleAt !== null && now >= l.settleAt;
    if (gone !== Infinity) moving = true;
    const tweens = [l.x, l.y, l.alpha, l.scale, l.speed, l.colour];
    if (tweens.some((t) => progress(t, now) < 1)) moving = true;

    const x = valueOf(l.x, now, rm);
    const y = valueOf(l.y, now, rm);
    const isAsking = asking(l) && l.leftAt === null;
    const mix = rm ? (progress(l.colour, now) < 0.5 ? 0 : 1) : smooth(progress(l.colour, now));

    let alpha = valueOf(l.alpha, now) * strength;
    if (l.bornAt !== -Infinity) {
      const born = clamp01((now - l.bornAt) / dials.fadeMs);
      if (born < 1) moving = true;
      alpha *= born;
    }
    const leaving = leaveWindow(l, dials, opts);
    if (leaving) alpha *= 1 - clamp01((now - leaving.from) / leaving.dur);
    if (rm) {
      alpha *= Math.min(
        dip(l.x, l.x.from !== l.x.to, now), dip(l.y, l.y.from !== l.y.to, now),
        dip(l.scale, l.scale.from !== l.scale.to, now), dip(l.colour, l.colour.from !== l.colour.to, now),
      );
    }

    const speed = rm || settled ? 0 : valueOf(l.speed, now);
    const breathing = isAsking && !rm;
    if (breathing || speed > 0) moving = true;
    const particles: FrameParticle[] = [];
    if (!rm && !settled) {
      const travel = travelAt(l, now, dials);
      for (let k = 0; k < dials.particlesPerLane; k++) {
        const p = (phase(l.id, k) + travel) % 1;
        const head = p * x;
        particles.push({ x: head, tail: Math.max(0, head - dials.trailLength * speed) });
      }
    }

    dots.push({
      id: l.id,
      kind: l.id === CLUSTER_ID ? "cluster" : settled ? "landed" : "run",
      count: l.count,
      x, y,
      scale: valueOf(l.scale, now, rm),
      alpha,
      speed,
      colour: mix >= 0.5 ? l.colour.to : l.colour.from,
      colourFrom: l.colour.from,
      colourTo: l.colour.to,
      colourMix: mix,
      breathing,
      breath: breathing && l.askedAt !== null ? Math.sin((2 * Math.PI * (now - l.askedAt)) / dials.breathPeriodMs) : 0,
      particles,
    });

    if (l.burstAt !== null && now < l.burstAt + dials.burstMs) {
      moving = true;
      if (now >= l.burstAt) bursts.push({ id: l.id, x, y, progress: clamp01((now - l.burstAt) / dials.burstMs), rays: dials.burstRays, colour: "--status-done" });
    }
  }
  return { columns: COLUMNS, dots, bursts, dimmed: state.attention, moving, landed: landedCount };
}
