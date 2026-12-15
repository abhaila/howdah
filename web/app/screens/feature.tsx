/**
 * The Feature page: Plan, Build and Review (HOW-114, T7, DT2, DT3, DT5, DT7; HOW-116, T13, DT8;
 * docs/designs/feature-canvas.md FC-2, FC-3, FC-4, FC-6, FC-7, FCD-1, FCD-3, FCD-5–FCD-12, R5, R9).
 *
 * FCD-1's frame, built from the run view's own parts so it reads as the same app:
 *
 *   header  ‹ Features · name · phase glyph + word · save status · [one primary action] · More
 *   tabs    1 Plan · 2 Build · 3 Review            (Tabs "Feature"; the pane is its tabpanel)
 *   body    canvas (all remaining room)  |  side panel 320px (its own ScrollPane)
 *
 * Under 1100px of PANE the side panel becomes the existing Drawer (⌘I, remembered, resizable)
 * and the canvas takes the pane; anything waiting on you stays in the header, so a closed
 * drawer never hides an ask (FCD-11). Focus (F) gives the pane the window, as on a run.
 *
 * The opening tab follows the phase — Drawing or Approved opens Plan, anything later opens
 * Build, every child terminal opens Review — and within a session the last tab visited wins
 * (sessionStorage). A `?tab=plan|build|review`
 * in the URL beats both: a run's "Part of <feature>" chip opens Build that way (HOW-122).
 *
 * START A RUN (HOW-122) is the single-run path: a link to New run with the feature attached
 * (`/new?feature=<id>`), enabled once the feature has an approved revision. New run sends the
 * feature as the run's `feature` input (core/feature.ts `featureInput`), which is how the run
 * shows up on Build. Launching plan-feature is Approve's (HOW-115), not this button's.
 *
 * PLAN draws on the latest saved scene and saves it as FCD-3 and R5 say: after 2 s idle when
 * its hash changed, on leaving, and right before Approve (feature/autosave.ts). A save refused
 * because another tab saved first is the panel line "This drawing changed in another tab" with
 * Reload and this tab's copy as a download, and autosave stops (R9). Approve saves, then sends
 * the hash it saved; the route then claims and starts the revision's plan (HOW-115,
 * web/feature.ts claimAndLaunchPlan).
 *
 * AFTER APPROVE (HOW-115, FCD-4) the plan's ask is one key away and never copied. The header
 * reads "Planning · waiting on you" as a link to the plan run's `#needs-input`. The panel's
 * first block (feature/plan-status.tsx) is that ask, or "Launch did not start" + Retry. `A`
 * goes to the ask. While the plan's proposal is open, the boxes its slices change are ringed
 * on the canvas (`outlines`, an overlay like the glyphs), solid for the selected slice. The
 * plan run lists every box but builds none, so it lends no box its glyph.
 *
 * THE CO-PILOT (HOW-124, docs/designs/feature-copilot.md CP-3) is a 300px column right of the Plan
 * panel from 1350px of pane (`COPILOT_SIDE_FROM`; below that, at the panel's foot, and in the
 * drawer under 1100px), showing only its Picture section for now: the
 * structural gaps `pictureGaps` finds in the live drawing, a count per kind. Selecting a kind
 * rings its shapes through the same overlay as the proposal rings (`mergeOutlines`, FCD-7), and
 * `p` goes to the list. The gaps are information: Approve is never blocked by one, only
 * confirmed with them listed.
 *
 * QUESTION MY DRAWING (HOW-126, CP-1, CP-5) is an outline button beside Approve, and `q`. It saves
 * the drawing, then POSTs `/copilot` — web/copilot.ts pressCopilot starts the feature's co-pilot
 * run, joins it, or answers its standing question with a look-again. The question it asks is ONE
 * card (feature/copilot-card.tsx), at most 280px: pinned beside the first element it is about (a
 * `note` mark, with that element ringed — overlays, never scene elements, FCD-7), or at the top of
 * the co-pilot panel when it is about the whole picture or its element is gone. Send and Skip are
 * answers through the same route. While a turn runs the card spins, Plan polls, and the operator
 * may keep drawing; if no turn is running and no new question appears within two minutes
 * (COPILOT_STOPPED_MS) the card says "The co-pilot stopped" with a link to its run. Every saved
 * scene's PNG is uploaded for the turn to look at (`uploadPreview`, best effort). Lavender, never
 * amber: the operator asked for these questions.
 *
 * BUILD shows the latest APPROVED scene read-only with one status glyph per box that has runs
 * (feature/overlay.tsx, an HTML overlay that never touches the scene — FCD-7, FCD-10).
 *
 * REVIEW (HOW-116) shows the same approved scene with the Where lens (feature/where.tsx: FC-6's
 * markers in FCD-9's vocabulary, all overlay), the untagged figure and the two lanes in a band
 * under the picture that is never behind a toggle (feature/untagged-band.tsx, S3), and the panel
 * (feature/review-panel.tsx) that says every marker again in words, with the map proof (2c).
 * Export ADR (FC-7) and Present (FCD-5, `P`) are under More. A ready feature opens on Review.
 *
 * No amber anywhere except a run that is waiting on you; red only for a run that failed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Download, Maximize2, Minimize2, MoreHorizontal, PanelRight, Play, RotateCw, Sparkles } from "lucide-react";
import { useDocumentTitle } from "@/lib/page";
import { navigate } from "@/lib/nav";
import { useEscapeLayer, useShortcuts } from "@/lib/shortcuts";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Drawer, useDrawer } from "@/components/ui/drawer";
import { EmptyState } from "@/components/ui/empty-state";
import { Kbd } from "@/components/ui/kbd";
import { Menu } from "@/components/ui/menu";
import { ScrollPane } from "@/components/ui/scroll-pane";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, tabPanelProps } from "@/components/ui/tabs";
import { Toolbar } from "@/components/ui/toolbar";
import { Tooltip } from "@/components/ui/tooltip";
import { LiveStrip } from "../swarm/live-strip";
import { Truncate } from "@/components/ui/truncate";
import { useToast } from "@/components/ui/toast";
import { approvalProblems, boundText, gapCounts, isTerminal, latestRevision, PICTURE_KINDS, pictureGaps, resolvePicture, type BoxRef, type Decision, type PhaseKind, type PictureGap, type PictureKind, type Scene } from "../../../core/feature";
import { adrFiles, featureAdr } from "../../../core/feature-adr";
import type { OperatorAnswer } from "../../../core/answer";
import { levelsSummary, understandingRows } from "../../../core/copilot-levels";
import type { FeatureView } from "../../feature";

const NO_OUTLINES: readonly OutlineItem[] = [];
const NO_ITEMS: readonly OverlayItem[] = [];
const NO_MARKS: readonly Mark[] = [];
const NO_BOXES: readonly BoxRef[] = [];
const NO_DECISIONS: readonly Decision[] = [];

/**
 * HOW-115 (FCD-4): one ring per box any open-proposal slice names, solid for the selected
 * slice's boxes. A box missing from `boxes` (unbound since) gets nothing; neighbours are not
 * ringed — a slice changes its boxes and only reads its neighbours.
 */
export function proposalOutlines(proposal: FeatureView["proposal"], boxes: readonly BoxRef[], selected: string | null): readonly OutlineItem[] {
  if (!proposal || proposal.slices.length === 0) return NO_OUTLINES;
  const out: OutlineItem[] = [];
  for (const b of boxes) {
    const by = proposal.slices.filter((s) => s.boxes.includes(b.slug));
    if (by.length === 0) continue;
    out.push({ elementId: b.element_id, strong: by.some((s) => s.id === selected), label: `${b.name}, proposed to change by ${by.map((s) => s.title).join("; ")}` });
  }
  return out.length ? out : NO_OUTLINES;
}

/** HOW-124: one strong gap ring per gap of the selected kind, on the element the gap is about */
export function gapOutlines(gaps: readonly PictureGap[], kind: PictureKind | null): readonly OutlineItem[] {
  if (kind === null) return NO_OUTLINES;
  const out = gaps.filter((g) => g.kind === kind && g.element_ids[0] !== undefined).map((g): OutlineItem => ({ elementId: g.element_ids[0]!, strong: true, label: g.message, kind: "gap" }));
  return out.length ? out : NO_OUTLINES;
}

/**
 * HOW-124: the Plan canvas's rings — the proposal's and the selected gaps' — with one ring per
 * element (the host keys a ring by its element id); where both name an element, the gap's wins.
 */
export function mergeOutlines(plan: readonly OutlineItem[], gaps: readonly OutlineItem[]): readonly OutlineItem[] {
  if (gaps.length === 0) return plan;
  const seen = new Set<string>();
  const out: OutlineItem[] = [];
  for (const o of [...gaps, ...plan]) if (!seen.has(o.elementId)) { seen.add(o.elementId); out.push(o); }
  return out;
}
import { STATUS_LABEL, StatusGlyph } from "../status";
import { createAutosave, excalidrawFile, forgetKeptCopy, keptCopyToOffer, type Autosave, type Drawing, type KeptCopy, type SaveState } from "../feature/autosave";
import { BuildPanel } from "../feature/build-panel";
import { CanvasLoader, CanvasSkeleton } from "../feature/canvas-loader";
import type { CanvasApi, CanvasScene, FeatureCanvasProps, Mark, OutlineItem, OverlayItem } from "../feature/excalidraw-host";
import { COPILOT_LIST, CopilotPanel, type PinRequest } from "../feature/copilot-panel";
import { ghostCount, ghostInsert, ghostLayout, ghostMarks } from "../feature/ghost";
import { ghostMissingEnds } from "../../../core/copilot-ghost";
import { CopilotCard } from "../feature/copilot-card";
import { Hint } from "./frame";
import { buildOverlay, runHref } from "../feature/overlay";
import { PlanPanel } from "../feature/plan-panel";
import { PlanStatus, planRunOf } from "../feature/plan-status";
import { PresentLine, presentSteps, stepMarks } from "../feature/present";
import { ReviewLenses, useProof } from "../feature/review-panel";
import { UntaggedBand } from "../feature/untagged-band";
import { whereOverlay } from "../feature/where";
import { COPILOT_POLL_MS, postFeature, uploadPreview, useFeature } from "../feature/use-feature";

/** HOW-126: no new question and no turn running for this long after a press or answer → "stopped" */
export const COPILOT_STOPPED_MS = 120_000;

/** HOW-126: the element a question is pinned beside — its first `about`, while it is in the drawing */
export function copilotTarget(about: readonly string[] | undefined, scene: Scene | null): string | null {
  const first = about?.[0];
  return first && scene?.elements.some((e) => e.id === first && e.isDeleted !== true) ? first : null;
}

/** links that wear Button's appearance: an `<a>` because each goes somewhere */
const OUTLINE = buttonVariants({ variant: "outline" });
const OUTLINE_SM = buttonVariants({ variant: "outline", size: "sm" });
const GHOST_SM = buttonVariants({ variant: "ghost", size: "sm" });
const GHOST_ICON = buttonVariants({ variant: "ghost", size: "icon" });
/** HOW-122: Start a run is primary on Build and outline beside Approve on Plan */
const START_PRIMARY = buttonVariants({ size: "sm" });
/**
 * HOW-122: with Start a run beside Approve, the header no longer fits a 1024px window (the pane is
 * ~975px), so under 1100px of pane Start a run and Focus keep their glyph, name and tooltip but drop
 * the visible word. `run-wide` waits until 860px, which is too late for this header.
 */
const START_LABEL = "@max-[1100px]:hidden";

export type FeatureTab = "plan" | "build" | "review";
const TABS: Array<{ value: FeatureTab; label: string; hint: string }> = [
  { value: "plan", label: "Plan", hint: "1" },
  { value: "build", label: "Build", hint: "2" },
  { value: "review", label: "Review", hint: "3" },
];
const isTab = (t: string | null): t is FeatureTab => t === "plan" || t === "build" || t === "review";

/** FCD-11: the side panel stands beside the canvas from this much PANE, and is a drawer below it */
export const PANEL_SIDE_FROM = 1100;
/**
 * HOW-124: the co-pilot's 300px column stands beside the Plan panel only from this much pane.
 * Below it the canvas would be under 730px, where Excalidraw drops into its compact (phone)
 * layout, so the co-pilot sits at the foot of the Plan panel instead (in the drawer under 1100).
 */
export const COPILOT_SIDE_FROM = 1350;
const FOCUS_KEY = "howdah.feature.focus";
export const tabKey = (id: string) => `howdah.feature.${id}.tab`;

/**
 * FCD-1: the opening tab follows the phase; the last tab visited in this session wins; and a
 * tab the URL asks for (`?tab=`, HOW-122's run chip) beats both
 */
export function openingTab(id: string, phase: PhaseKind, store: Pick<Storage, "getItem"> | null = typeof sessionStorage === "undefined" ? null : sessionStorage, asked: string | null = null): FeatureTab {
  if (isTab(asked)) return asked;
  let kept: string | null = null;
  try { kept = store?.getItem(tabKey(id)) ?? null; } catch { kept = null; }
  if (isTab(kept)) return kept;
  // HOW-116 (FCD-1): every child terminal → Review
  return phase === "drawing" || phase === "approved" ? "plan" : phase === "ready" ? "review" : "build";
}

/** HOW-116 (FC-7): hand the browser a file to save */
function download(blob: Blob, name: string): void {
  if (typeof URL.createObjectURL !== "function") return;
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 0);
}

/**
 * the width of the element `ref` holds, kept live (window width where there is no ResizeObserver).
 * `ready` re-runs the measurement once the element exists: the page renders a skeleton (no ref)
 * until the feature loads, and measured only then the width stayed the WINDOW's (HOW-124).
 */
function usePaneWidth(ref: React.RefObject<HTMLElement | null>, ready = true): number {
  const [w, setW] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setW(el.clientWidth || window.innerWidth);
    measure();
    if (typeof ResizeObserver === "undefined") { window.addEventListener("resize", measure); return () => window.removeEventListener("resize", measure); }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, ready]);
  return w;
}

type SceneLoad =
  | { kind: "loading" }
  | { kind: "ready"; hash: string | null; scene: CanvasScene }
  | { kind: "unreadable"; unreadable: string; previous: string | null; reason: string }
  | { kind: "error"; message: string };

async function fetchScene(id: string, hash?: string | null): Promise<SceneLoad> {
  const res = await fetch(`/api/features/${encodeURIComponent(id)}/scene${hash ? `?hash=${encodeURIComponent(hash)}` : ""}`).catch(() => null);
  if (!res) return { kind: "error", message: "The viewer's server did not answer." };
  const body = (await res.json().catch(() => ({}))) as { scene_hash?: string | null; elements?: CanvasScene["elements"]; files?: CanvasScene["files"]; unreadable?: string; previous?: string | null; error?: string };
  if (res.status === 422 && body.unreadable) return { kind: "unreadable", unreadable: body.unreadable, previous: body.previous ?? null, reason: body.error ?? "The drawing cannot be read." };
  if (!res.ok) return { kind: "error", message: body.error ?? `The server answered ${res.status}.` };
  return { kind: "ready", hash: body.scene_hash ?? null, scene: { elements: body.elements ?? [], files: body.files ?? {} } };
}

/** the header's save status (FCD-3): muted words, never red; Retry where a save failed */
export function SaveStatus({ state, onRetry }: { state: SaveState | null; onRetry: () => void }) {
  // a feature with no drawing yet has nothing saved to report
  if (!state || (state.kind === "saved" && state.hash === null)) return null;
  const quiet = "inline-flex shrink-0 items-center gap-1 text-sm text-muted-foreground";
  if (state.kind === "saved") return <span className={quiet} data-slot="save-status" data-state="saved"><Check aria-hidden className="size-3.5" />Saved</span>;
  if (state.kind === "pending" || state.kind === "saving") return <span className={quiet} data-slot="save-status" data-state="saving" aria-live="polite">Saving…</span>;
  if (state.kind === "conflict") return <span className={quiet} data-slot="save-status" data-state="conflict">Not saved<span className="@max-[860px]:hidden">: changed in another tab</span></span>;
  return (
    <span className={quiet} data-slot="save-status" data-state="error">
      <Tooltip content={state.message}><span>Not saved</span></Tooltip>
      <Button variant="ghost" size="sm" onClick={onRetry}><RotateCw aria-hidden />Retry</Button>
    </span>
  );
}

/** R9: the line a refused tab shows — Reload, and this tab's copy as a `.excalidraw` download */
export function ConflictNotice({ drawing, featureName, onReload }: { drawing: Drawing | null; featureName: string; onReload: () => void }) {
  const href = useMemo(() => (drawing && typeof URL.createObjectURL === "function" ? URL.createObjectURL(new Blob([excalidrawFile(drawing)], { type: "application/json" })) : null), [drawing]);
  useEffect(() => () => { if (href) URL.revokeObjectURL(href); }, [href]);
  return (
    <div role="alert" data-slot="save-conflict" className="flex flex-col gap-2 rounded-[var(--radius)] border border-input p-3 text-sm">
      <p className="m-0 font-medium text-foreground">This drawing changed in another tab</p>
      <p className="m-0 text-muted-foreground">This tab's changes were not saved, so nothing was overwritten. Reload to see the other tab's drawing; download this tab's copy first to keep it.</p>
      <span className="flex flex-wrap gap-2">
        <Button size="sm" onClick={onReload}><RotateCw aria-hidden />Reload</Button>
        {href && <a className={OUTLINE_SM} href={href} download={`${featureName || "feature"}.excalidraw`} data-slot="download-copy"><Download aria-hidden />Download your copy</a>}
      </span>
    </div>
  );
}

function KeptNotice({ onRestore, onDiscard }: { onRestore: () => void; onDiscard: () => void }) {
  return (
    <div data-slot="kept-copy" className="flex flex-col gap-2 rounded-[var(--radius)] border border-input p-3 text-sm">
      <p className="m-0 font-medium text-foreground">Restore the drawing you left</p>
      <p className="m-0 text-muted-foreground">The last time this page closed, its latest changes may not have reached the server. A copy was kept in this browser.</p>
      <span className="flex gap-2">
        <Button size="sm" onClick={onRestore}>Restore it</Button>
        <Button variant="ghost" size="sm" onClick={onDiscard}>Discard</Button>
      </span>
    </div>
  );
}

/** FCD-3's scene-unreadable row: say so, and offer the previous drawing */
function Unreadable({ load, onOpenPrevious }: { load: Extract<SceneLoad, { kind: "unreadable" }>; onOpenPrevious: () => void }) {
  return (
    <div data-slot="scene-unreadable" className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6">
      <EmptyState title="This drawing cannot be read" actions={load.previous ? <Button variant="outline" onClick={onOpenPrevious}>Open the previous drawing</Button> : undefined}>
        <span role="alert">{load.reason}</span>
      </EmptyState>
    </div>
  );
}

const throttle = 250;

export function FeaturePage({ id, Canvas = CanvasLoader }: { id: string; Canvas?: React.ComponentType<Omit<FeatureCanvasProps, "host">> }) {
  const [tab, setTabState] = useState<FeatureTab | null>(null);
  // HOW-126: Plan polls only while the co-pilot is thinking (its state, or a press on its way)
  const [copilotPending, setCopilotPending] = useState<{ since: number; seq: number } | null>(null);
  const [copilotPoll, setCopilotPoll] = useState(false);
  const { view, error, reload } = useFeature(id, { poll: tab === "build" || tab === "review" || (tab === "plan" && copilotPoll), pollMs: tab === "plan" ? COPILOT_POLL_MS : undefined });
  const { toast } = useToast();
  useDocumentTitle(view?.state.name ? `${view.state.name} · Feature` : "Feature");

  // the opening tab, once the phase is known
  useEffect(() => { if (view && tab === null) setTabState(openingTab(id, view.phase.kind, undefined, new URLSearchParams(location.search).get("tab"))); }, [view, tab, id]);

  // ---- layout: the panel beside the canvas, or a drawer (FCD-11)
  const page = useRef<HTMLDivElement | null>(null);
  const paneWidth = usePaneWidth(page, !!view && tab !== null);
  const narrow = paneWidth < PANEL_SIDE_FROM;
  const copilotBeside = paneWidth >= COPILOT_SIDE_FROM;
  const drawer = useDrawer("howdah.feature.panel");
  const panelButton = useRef<HTMLButtonElement | null>(null);
  const [focus, setFocusState] = useState(() => { try { return sessionStorage.getItem(FOCUS_KEY) === "1"; } catch { return false; } });
  const setFocus = useCallback((on: boolean) => { setFocusState(on); try { sessionStorage.setItem(FOCUS_KEY, on ? "1" : "0"); } catch { /* ignore */ } }, []);
  useEffect(() => {
    if (!focus) return;
    document.documentElement.dataset.runFocus = "1";
    return () => { delete document.documentElement.dataset.runFocus; };
  }, [focus]);
  useEscapeLayer(() => setFocus(false), { active: focus, kind: "drawer" });
  // HOW-116 (FCD-5): Present is Focus plus the trimmed lens; Esc leaves both at once
  const [present, setPresent] = useState(false);
  const [presentAt, setPresentAt] = useState(0);
  const enterPresent = useCallback(() => { setPresentAt(0); setPresent(true); setFocus(true); }, [setFocus]);
  const leavePresent = useCallback(() => { setPresent(false); setFocus(false); }, [setFocus]);
  useEscapeLayer(leavePresent, { active: present, kind: "drawer" });

  // ---- the drawing on Plan
  const closed = view?.state.closed ?? false;
  const [planLoad, setPlanLoad] = useState<SceneLoad>({ kind: "loading" });
  const [planKey, setPlanKey] = useState(0); // a remount of the canvas: Reload, Restore, previous
  const loadPlan = useCallback(async (hash?: string | null) => {
    setPlanLoad({ kind: "loading" });
    const l = await fetchScene(id, hash);
    setPlanLoad(l);
    setPlanKey((k) => k + 1);
    return l;
  }, [id]);
  useEffect(() => { if (tab === "plan" && planLoad.kind === "loading" && planKey === 0) void loadPlan(); }, [tab, planLoad.kind, planKey, loadPlan]);

  // HOW-119: Build unmounts the Plan canvas, and Plan comes back as a NEW canvas. Handed
  // `planLoad.scene` — the drawing this page OPENED on — it showed that, and the autosave that
  // lived through the trip read the stale drawing's onChange as an edit and saved it over the
  // operator's work. So leaving Plan keeps where it left off, pending edit included
  // (`change` runs synchronously in onSceneChange), and Plan reopens on that. It is tagged with
  // the load it belongs to, so anything that loads a new drawing (Reload, Restore, the previous
  // drawing, close/reopen) supersedes it without having to remember to. It is NOT written back
  // into `planLoad`: that would recreate the autosave on a stale base and a false R9 refusal.
  const [planReturn, setPlanReturn] = useState<{ load: SceneLoad; scene: CanvasScene } | null>(null);

  const [save, setSave] = useState<SaveState | null>(null);
  const autosave = useRef<Autosave | null>(null);
  const [base, setBase] = useState<string | null>(null);
  useEffect(() => {
    if (planLoad.kind !== "ready" || closed) { autosave.current = null; return; }
    // an unreadable latest that the operator chose to replace with the previous drawing saves on top of the LATEST
    // a save state that says the same thing is not news: Excalidraw raises onChange on every
    // re-render, and a fresh {kind:"pending"} each time would re-render the page for nothing
    const onState = (next: SaveState) => setSave((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    const a = createAutosave({ featureId: id, base: base ?? planLoad.hash, onState, initial: planLoad.scene as unknown as Drawing });
    autosave.current = a;
    setSave({ kind: "saved", hash: planLoad.hash });
    const onHide = () => a.pagehide();
    window.addEventListener("pagehide", onHide);
    return () => { window.removeEventListener("pagehide", onHide); void a.flush(); a.dispose(); };
  }, [planLoad, closed, id, base]);
  const flush = useCallback(async () => (autosave.current ? autosave.current.flush() : planLoad.kind === "ready" ? planLoad.hash : null), [planLoad]);
  const saveNow = useRef<SaveState | null>(null);
  saveNow.current = save;

  const setTab = useCallback((t: FeatureTab) => {
    if (t !== "review") setPresent(false);
    if (tab === "plan" && t !== "plan" && planLoad.kind === "ready") {
      const d = autosave.current?.latest();
      if (d) setPlanReturn({ load: planLoad, scene: d as unknown as CanvasScene });
    }
    setTabState(t);
    try { sessionStorage.setItem(tabKey(id), t); } catch { /* unremembered is fine */ }
  }, [id, tab, planLoad]);

  // OV-12: a copy kept on the last pagehide, offered when it differs from the latest scene
  const [kept, setKept] = useState<KeptCopy | null>(null);
  useEffect(() => {
    if (planLoad.kind !== "ready" || closed) return;
    let live = true;
    void keptCopyToOffer(id, planLoad.hash).then((k) => { if (live) setKept(k); });
    return () => { live = false; };
  }, [planLoad, closed, id]);

  // the live drawing, for the panel's verdict (throttled: Excalidraw reports every pointer move)
  const [liveScene, setLiveScene] = useState<Scene | null>(null);
  const pendingScene = useRef<CanvasScene | null>(null);
  const sceneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSceneChange = useCallback((s: CanvasScene) => {
    autosave.current?.change(s);
    pendingScene.current = s;
    if (sceneTimer.current === null) sceneTimer.current = setTimeout(() => { sceneTimer.current = null; if (pendingScene.current) setLiveScene({ elements: pendingScene.current.elements as unknown as Scene["elements"] }); }, throttle);
  }, []);
  useEffect(() => () => { if (sceneTimer.current) clearTimeout(sceneTimer.current); }, []);
  useEffect(() => { if (planLoad.kind === "ready") setLiveScene({ elements: planLoad.scene.elements as unknown as Scene["elements"] }); }, [planLoad]);
  const [selection, setSelection] = useState<string[]>([]);
  const [api, setApi] = useState<CanvasApi | null>(null);
  // HOW-126 (CP-2): each saved scene's PNG, once, for the co-pilot — skipped when the drawing moved
  // on while it was exported, so a picture is never filed under a hash it does not show
  const uploaded = useRef<string | null>(null);
  useEffect(() => {
    if (save?.kind !== "saved" || !save.hash || !api || closed || uploaded.current === save.hash) return;
    const hash = save.hash;
    uploaded.current = hash;
    void (async () => {
      try {
        const png = await api.exportPng();
        const still = saveNow.current;
        if (still?.kind === "saved" && still.hash === hash) await uploadPreview(id, hash, png);
        else uploaded.current = null;
      } catch { uploaded.current = null; }
    })();
  }, [save, api, id, closed]);
  const [bindRequest, setBindRequest] = useState(0);
  const requestBind = useCallback(() => setBindRequest((n) => n + 1), []);

  // ---- the drawing on Build: the latest APPROVED scene
  const approved = view?.approvedScene ?? null;
  const [buildLoad, setBuildLoad] = useState<SceneLoad>({ kind: "loading" });
  useEffect(() => {
    if ((tab !== "build" && tab !== "review") || approved === null) return;
    let live = true;
    void fetchScene(id, approved).then((l) => { if (live) setBuildLoad(l); });
    return () => { live = false; };
  }, [tab, approved, id]);
  const rev = view ? latestRevision(view.state) : null;
  // only the runs the server put on a box: the plan run lists every box (it plans them all) but
  // builds none, so it never lends a box its glyph — its ask is the header and the panel's top row
  const overlay = useMemo(() => {
    if (!view || !rev) return [];
    const onBox = new Set(view.byBox.flatMap((g) => g.runs));
    return buildOverlay(rev.boxes, view.runs.filter((r) => onBox.has(r.id)));
  }, [view, rev]);
  // HOW-115 (FCD-4): while the plan's proposal is open, ring the boxes its slices name — on Build
  // over the approved picture, on Plan over the drawing — the selected slice's solid
  const [selectedSlice, setSelectedSlice] = useState<string | null>(null);
  const proposal = view?.proposal ?? null;
  useEffect(() => { if (selectedSlice && !proposal?.slices.some((s) => s.id === selectedSlice)) setSelectedSlice(null); }, [proposal, selectedSlice]);
  const buildOutlines = useMemo(() => (view && rev ? proposalOutlines(proposal, rev.boxes, selectedSlice) : NO_OUTLINES), [view, rev, proposal, selectedSlice]);
  const planOutlines = useMemo(() => (view ? proposalOutlines(proposal, view.state.boxes, selectedSlice) : NO_OUTLINES), [view, proposal, selectedSlice]);

  // ---- Review (HOW-116): the Where lens over the approved picture, and Present
  const where = view?.where ?? null;
  const [reviewApi, setReviewApi] = useState<CanvasApi | null>(null);
  const steps = useMemo(() => (view && rev ? presentSteps(view.state, rev) : []), [view, rev]);
  // the same "finished" the panel counts: until one run has, there is nothing to compare, and
  // the canvas says so rather than marking every box "not touched" (FCD-3)
  const finishedCount = where ? Object.values(where.runs).filter((r) => isTerminal(r.status)).length : 0;
  const lens = useMemo(() => {
    if (!view || !rev || !where || finishedCount === 0) return null;
    const base = whereOverlay(where, rev, present ? "present" : "review", (slug) => {
      const b = rev.boxes.find((x) => x.slug === slug);
      if (b) reviewApi?.scrollTo(b.element_id);
    });
    return present ? { overlay: base.overlay, marks: [...base.marks, ...stepMarks(steps[presentAt], rev, view.state.decisions)] } : base;
  }, [view, rev, where, finishedCount, present, presentAt, steps, reviewApi]);
  const proof = useProof(id, tab === "review" && !!where, finishedCount);
  const [exporting, setExporting] = useState(false);
  const exportAdr = useCallback(async () => {
    if (!view || !rev) return;
    setExporting(true);
    try {
      const files = adrFiles(id, rev.revision);
      download(new Blob([featureAdr({ state: view.state, revision: rev, pictureFile: files.picture })], { type: "text/markdown" }), files.markdown);
      if (reviewApi) download(await reviewApi.exportPng(), files.picture);
      else toast("The drawing has not loaded, so only the markdown was saved.", "error");
      toast(`Saved ${files.markdown}${reviewApi ? ` and ${files.picture}` : ""}.`);
    } catch (err) {
      toast(`The picture could not be exported: ${(err as Error).message}`, "error");
    } finally {
      setExporting(false);
    }
  }, [view, rev, id, reviewApi, toast]);

  // ---- Approve (FC-4, R5, R17): save first, then send the hash that was saved
  const livePicture = view && liveScene ? resolvePicture(view.state, liveScene) : view?.picture;
  const liveProblems = view ? (liveScene ? approvalProblems(view.state, liveScene, livePicture) : view.problems) : [];
  // HOW-124 (CP-3): the Picture checks, over the same throttled drawing the verdict reads
  const liveGaps = useMemo(() => (view && liveScene ? pictureGaps(view.state, liveScene, livePicture) : []), [view, liveScene]); // eslint-disable-line react-hooks/exhaustive-deps
  const [gapKind, setGapKind] = useState<PictureKind | null>(null);
  useEffect(() => { if (gapKind !== null && !liveGaps.some((g) => g.kind === gapKind)) setGapKind(null); }, [gapKind, liveGaps]);
  const selectedGapOutlines = useMemo(() => gapOutlines(liveGaps, gapKind), [liveGaps, gapKind]);
  const canvasOutlines = useMemo(() => mergeOutlines(planOutlines, selectedGapOutlines), [planOutlines, selectedGapOutlines]);
  const selectGapKind = useCallback((kind: PictureKind | null) => {
    setGapKind(kind);
    const first = kind === null ? undefined : liveGaps.find((g) => g.kind === kind)?.element_ids[0];
    if (first) api?.scrollTo(first);
  }, [liveGaps, api]);
  const [confirming, setConfirming] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const nextRevision = (rev?.revision ?? 0) + 1;
  const approve = useCallback(async () => {
    setApproving(true); setApproveError(null);
    try {
      const hash = await flush();
      if (hash === null) { setApproveError("The drawing could not be saved, so it was not approved."); return; }
      const r = await postFeature(id, "/approve", { scene_hash: hash });
      if (!r.ok) { setApproveError(r.error); return; }
      await reload();
      toast(`Approved revision ${nextRevision}.`);
    } finally {
      setApproving(false);
    }
  }, [flush, id, reload, toast, nextRevision]);

  const setClosed = useCallback(async (close: boolean) => {
    if (close) await flush();
    const r = await postFeature(id, close ? "/close" : "/reopen");
    if (!r.ok) { toast(r.error, "error"); return; }
    await reload();
    setPlanKey(0); setPlanLoad({ kind: "loading" });
  }, [flush, id, reload, toast]);

  const conflict = save?.kind === "conflict";
  // R9: a refused save is said in the panel; below 1100px that is a drawer, so it opens itself —
  // the operator's next keystroke would otherwise go into a drawing that will never be saved
  const openDrawer = drawer.setOpen;
  useEffect(() => { if (conflict && narrow) openDrawer(true); }, [conflict, narrow, openDrawer]);
  const canApprove = !!view && !closed && !conflict && liveProblems.length === 0 && planLoad.kind === "ready";
  // HOW-122: a run can start once there is an approved picture for it to cover
  const startHref = `/new?feature=${encodeURIComponent(id)}`;
  const canStart = !!view && !closed && view.state.revisions.length > 0;

  const planRun = view ? planRunOf(view) : null;
  const askTarget = view ? (planRun?.status === "needs-input" ? planRun : view.runs.find((r) => r.status === "needs-input") ?? null) : null;
  // HOW-124: `p` asks for the Picture list; the focus moves once the drawer (if any) has rendered it
  const [copilotFocus, setCopilotFocus] = useState(0);
  const goToCopilot = useCallback(() => {
    if (narrow) openDrawer(true);
    setCopilotFocus((n) => n + 1);
  }, [narrow, openDrawer]);
  useEffect(() => {
    if (copilotFocus === 0) return;
    const target = document.querySelector<HTMLElement>(`[data-slot="${COPILOT_LIST}"] [tabindex="0"]`) ?? document.querySelector<HTMLElement>('[data-slot="copilot-panel"]');
    target?.focus();
  }, [copilotFocus]);
  // ---- the co-pilot (HOW-126): Question my drawing, its card, and the stopped timer
  const copilot = view?.copilot ?? null;
  // HOW-130: Approve's confirm also shows the operator's levels — information, never a block
  const understanding = understandingRows(livePicture?.boxes ?? [], copilot?.history.levels);
  const levels = levelsSummary(understanding);
  const copilotAsk = copilot?.state === "asking" ? copilot.ask : null;
  const newerAsk = !!copilotPending && !!copilotAsk && copilotAsk.seq > copilotPending.seq;
  // a press or answer is settled by a newer question, or by any park (the panel shows its remedy)
  useEffect(() => {
    if (copilotPending && (newerAsk || copilot?.state === "parked" || copilot?.state === "ended")) setCopilotPending(null);
  }, [copilotPending, newerAsk, copilot?.state]);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!copilotPending) return;
    setClock(Date.now());
    const t = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(t);
  }, [copilotPending]);
  const copilotStopped = copilot?.state === "stopped"
    || (!!copilotPending && clock - copilotPending.since >= COPILOT_STOPPED_MS && copilot?.state !== "running" && !newerAsk);
  const copilotThinking = !copilotStopped && (copilot?.state === "starting" || copilot?.state === "running" || (!!copilotPending && !newerAsk));
  useEffect(() => { setCopilotPoll(copilotThinking); }, [copilotThinking]);
  const [copilotSending, setCopilotSending] = useState(false);
  const [closedSeq, setClosedSeq] = useState<number | null>(null);
  // HOW-131: a refused ANSWER is said on the card, in the server's words; a refused press is a toast
  const [copilotError, setCopilotError] = useState<string | null>(null);
  const askCopilot = useCallback(async (answer?: OperatorAnswer, drew = false) => {
    setCopilotSending(true);
    setCopilotError(null);
    try {
      await flush(); // the co-pilot reads the SAVED drawing
      const r = await postFeature(id, "/copilot", answer ? { answer, ...(drew ? { drew: true } : {}) } : {});
      if (!r.ok) { if (answer) setCopilotError(r.error); else toast(r.error, "error"); return; }
      setCopilotPending({ since: Date.now(), seq: copilotAsk?.seq ?? 0 });
      setClosedSeq(null);
      await reload();
    } finally {
      setCopilotSending(false);
    }
  }, [flush, id, toast, reload, copilotAsk]);
  const retryCopilot = useCallback(async () => {
    if (!copilot) return;
    const res = await fetch(`/api/runs/${encodeURIComponent(copilot.run_id)}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
    if (!res?.ok) { toast("The co-pilot's run could not be resumed.", "error"); return; }
    setCopilotPending({ since: Date.now(), seq: copilot.ask?.seq ?? 0 });
    await reload();
  }, [copilot, toast, reload]);
  // where the card goes: beside the element the question is about, else the top of the panel; a
  // thinking card stays where the last question was
  const lastAbout = useRef<string[]>([]);
  if (copilotAsk) lastAbout.current = copilotAsk.about;
  const copilotScene = planLoad.kind === "ready" ? liveScene : null;
  const cardTarget = copilotTarget(copilotAsk?.about ?? (copilotThinking || copilotStopped ? lastAbout.current : undefined), copilotScene);
  const showCard = tab === "plan" && !closed && ((copilotAsk && closedSeq !== copilotAsk.seq) || copilotThinking || copilotStopped);
  const onSendAnswer = useCallback((typed: string) => void askCopilot({ kind: "answer", typed, drawn: "" }), [askCopilot]);
  const onSkipQuestion = useCallback(() => void askCopilot({ kind: "skip", typed: "", drawn: "" }), [askCopilot]);
  // HOW-131 (CP-7, CP-8): the drawn part is the server's — the page only says that it drew
  const onDrewAnswer = useCallback((typed: string) => void askCopilot({ kind: "answer", typed, drawn: "" }, true), [askCopilot]);
  const onShowMe = useCallback(() => void askCopilot({ kind: "show-me", typed: "", drawn: "" }), [askCopilot]);
  useEffect(() => { setCopilotError(null); }, [copilotAsk?.seq]);
  // the standing question's sketch, laid out on the live drawing: an overlay until accepted
  const askGhost = copilotAsk?.ghost ?? null;
  const ghostOpen = !!askGhost && copilotAsk?.ghost_state === "open";
  const ghostBroken = useMemo(() => !!askGhost && !!copilotScene && ghostMissingEnds(askGhost, copilotScene.elements.filter((e) => e.isDeleted !== true).map((e) => e.id)).length > 0, [askGhost, copilotScene]);
  const sketch = useMemo(() => (askGhost && ghostOpen && copilotScene && !ghostBroken ? ghostLayout(askGhost, copilotScene.elements) : null), [askGhost, ghostOpen, copilotScene, ghostBroken]);
  const sketchMarks = useMemo((): readonly Mark[] => {
    if (!sketch || !view) return NO_MARKS;
    const names = new Map(view.state.boxes.map((b) => [b.element_id, b.name]));
    return ghostMarks(sketch, (elementId) => names.get(elementId) ?? (boundText(copilotScene, elementId) || "a shape"));
  }, [sketch, view, copilotScene]);
  const [ghostBusy, setGhostBusy] = useState(false);
  const decideGhost = useCallback(async (decision: "accepted" | "dismissed") => {
    if (!copilot || !copilotAsk) return;
    setGhostBusy(true);
    try {
      if (decision === "accepted") {
        if (!sketch || !api) return;
        // real elements, through the canvas: the ordinary change and the ordinary save follow
        api.insert(ghostInsert(sketch));
        // Excalidraw raises its change a render later; hand autosave the drawing as it now is, so
        // the save below already holds the accepted shapes
        onSceneChange(api.getScene());
        await flush();
      }
      const r = await postFeature(id, "/copilot/ghost", { generation: copilot.generation, visit: copilotAsk.visit, decision });
      if (!r.ok) { toast(r.error, "error"); return; }
      await reload();
    } finally {
      setGhostBusy(false);
    }
  }, [copilot, copilotAsk, sketch, api, onSceneChange, flush, id, toast, reload]);
  const onAcceptGhost = useCallback(() => void decideGhost("accepted"), [decideGhost]);
  const onDismissGhost = useCallback(() => void decideGhost("dismissed"), [decideGhost]);
  const cardGhost = useMemo(() => (askGhost && copilotAsk?.ghost_state ? { count: ghostCount(askGhost), state: copilotAsk.ghost_state, broken: ghostBroken } : null), [askGhost, copilotAsk?.ghost_state, ghostBroken]);
  // HOW-131 (CP-9): Pin as decision goes through the decisions route Plan's own form uses
  const pinFromCopilot = useCallback(async (pin: PinRequest): Promise<string | null> => {
    const r = await postFeature(id, "/decisions", { text: pin.text, tradeoff: "", boxes: pin.boxes, copilot: pin.copilot });
    if (!r.ok) return r.error;
    await reload();
    return null;
  }, [id, reload]);
  const onCloseCard = useCallback(() => setClosedSeq(copilotAsk?.seq ?? null), [copilotAsk]);
  const copilotCard = useMemo(() => (showCard ? (
    <CopilotCard
      ask={copilotAsk ? { question: copilotAsk.question, complete: copilotAsk.complete, seq: copilotAsk.seq } : null}
      thinking={copilotThinking}
      stopped={copilotStopped && copilot ? { href: `/run/${encodeURIComponent(copilot.run_id)}` } : null}
      sending={copilotSending}
      onDrew={onDrewAnswer}
      onShowMe={onShowMe}
      ghost={cardGhost}
      ghostBusy={ghostBusy}
      onAcceptGhost={onAcceptGhost}
      onDismissGhost={onDismissGhost}
      error={copilotError}
      onSend={onSendAnswer}
      onSkip={onSkipQuestion}
      onClose={copilotAsk ? onCloseCard : undefined}
      where={cardTarget ? "canvas" : "panel"}
    />
  ) : null), [showCard, copilotAsk, copilotThinking, copilotStopped, copilot, copilotSending, onSendAnswer, onSkipQuestion, onCloseCard, cardTarget, onDrewAnswer, onShowMe, cardGhost, ghostBusy, onAcceptGhost, onDismissGhost, copilotError]);
  const copilotMarks = useMemo((): readonly Mark[] => (copilotCard && cardTarget
    ? [{ id: "copilot-question", kind: "note", elementId: cardTarget, caption: copilotCard, label: "The co-pilot's question" }]
    : NO_MARKS), [copilotCard, cardTarget]);
  // the sketch first, the card above it; each keeps its identity while nothing about it changed
  const planMarks = useMemo((): readonly Mark[] => (sketchMarks.length === 0 ? copilotMarks : [...sketchMarks, ...copilotMarks]), [sketchMarks, copilotMarks]);
  const copilotRing = useMemo((): readonly OutlineItem[] => (copilotCard && cardTarget
    ? [{ elementId: cardTarget, strong: true, label: "What the co-pilot's question is about" }]
    : NO_OUTLINES), [copilotCard, cardTarget]);
  const planCanvasOutlines = useMemo(() => mergeOutlines(canvasOutlines, copilotRing), [canvasOutlines, copilotRing]);
  const copilotBlocked = copilot?.state === "parked" && !copilot.stale;
  const canQuestion = tab === "plan" && !closed && planLoad.kind === "ready" && !copilotBlocked;

  useShortcuts([
    { id: "feature.plan", scope: "A feature", label: "Plan: draw, bind and approve", keys: "1", run: () => setTab("plan") },
    { id: "feature.build", scope: "A feature", label: "Build: the approved picture and its runs", keys: "2", run: () => setTab("build") },
    { id: "feature.review", scope: "A feature", label: "Review: where the built work sits on the picture", keys: "3", run: () => setTab("review") },
    // HOW-116 (FCD-5): Present, and its steps while it is on
    { id: "feature.present", scope: "A feature", label: present ? "Leave Present" : "Present: step through the picture with its decisions", keys: "p", disabled: tab !== "review" || !where, run: () => (present ? leavePresent() : enterPresent()) },
    { id: "feature.present.next", scope: "Present", label: "Next step", keys: "arrowright", disabled: !present, run: () => setPresentAt((i) => Math.min(Math.max(0, steps.length - 1), i + 1)) },
    { id: "feature.present.prev", scope: "Present", label: "Previous step", keys: "arrowleft", disabled: !present, run: () => setPresentAt((i) => Math.max(0, i - 1)) },
    { id: "feature.export-adr", scope: "A feature", label: "Export the decisions and the picture as an ADR", keywords: "adr decisions markdown png", disabled: tab !== "review" || !rev, run: () => void exportAdr() },
    { id: "feature.focus", scope: "A feature", label: focus ? "Leave focus" : "Focus the pane (hide the sidebar and the panel)", keys: "f", run: () => { if (present) leavePresent(); else setFocus(!focus); } },
    { id: "feature.panel", scope: "A feature", label: drawer.open ? "Hide the panel" : "Show the panel", keys: "mod+i", disabled: !narrow, run: drawer.toggle },
    // HOW-122: no single key — the drawing owns single keys while it has focus (FCD-12)
    { id: "feature.start-run", scope: "A feature", label: "Start a run for this feature", keywords: "new launch", disabled: !canStart, run: () => navigate(startHref) },
    // HOW-115 (FCD-4): the ask is one key away — the plan's first, else any run waiting on you
    { id: "feature.ask", scope: "A feature", label: "Go to what this feature's runs are asking", keys: "a", disabled: !askTarget, run: () => askTarget && navigate(runHref(askTarget)) },
    { id: "feature.bind", scope: "A feature", label: "Bind the selection as a box or link", keys: "b", disabled: tab !== "plan" || closed, run: requestBind },
    // HOW-124: the co-pilot's Picture list, one key away
    { id: "feature.copilot", scope: "A feature", label: "Go to the co-pilot's Picture list", keys: "p", keywords: "gaps checks", disabled: tab !== "plan" || focus, run: goToCopilot },
    // HOW-126: one question at a time about the drawing (a look-again while one stands)
    { id: "feature.question", scope: "A feature", label: copilotAsk ? "Ask the co-pilot to look at the drawing again" : "Question my drawing: the co-pilot asks one question at a time", keys: "q", keywords: "copilot ask", disabled: !canQuestion || copilotThinking || copilotSending, run: () => void askCopilot() },
    // FC-2 / FCD-12: listed, handled by the canvas — the ? sheet has to say what Esc and single keys do there
    { id: "canvas.keys", scope: "Feature drawing", label: "Commands, even while the drawing has focus (its single keys are its own)", keys: "mod+k", passive: true },
    { id: "canvas.escape", scope: "Feature drawing", label: "Step out: text editing, then selection, then tool, then the drawing", keys: "escape", passive: true },
    { id: "canvas.tab", scope: "Feature drawing", label: "Leave the drawing", keys: "tab", passive: true },
    { id: "canvas.bind", scope: "Feature drawing", label: "Bind the selected shape as a box (from inside the drawing too)", keys: "b", passive: true },
  ]);

  if (error && !view) {
    return (
      <div data-screen="feature" className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center p-6">
        <EmptyState title="Could not open this feature" actions={<a className={OUTLINE} href="/features">Back to Features</a>}>
          <span role="alert">{error}</span>
        </EmptyState>
      </div>
    );
  }
  if (!view || tab === null) {
    return (
      <div data-screen="feature" className="flex min-h-0 min-w-0 flex-1 flex-col" role="status" aria-busy="true">
        <span className="sr-only">Loading the feature</span>
        <div className="run-head"><Skeleton className="h-5 w-64" /></div>
        <div className="flex min-h-0 flex-1"><CanvasSkeleton /></div>
      </div>
    );
  }

  const phase = view.phase;
  const waiting = view.runs.filter((r) => r.status === "needs-input");
  // HOW-115 (FCD-4): "Planning · waiting on you" — the phase IS the link to the plan's ask, with
  // the one amber glyph; any other run waiting on you keeps the separate link beside it
  const planWaiting = !closed && phase.kind === "planning" && planRun?.status === "needs-input" ? planRun : null;
  const otherWaiting = planWaiting ? waiting.filter((r) => r.id !== planWaiting.id) : waiting;
  const headStatus = planWaiting ? (
    <a className={GHOST_SM} href={runHref(planWaiting)} data-slot="feature-phase" data-plan-ask style={{ color: "var(--attention)" }} aria-label="Planning, waiting on you: open the plan's ask">
      <StatusGlyph status="needs-input" />{phase.word}<span className="run-wide">· waiting on you</span>
    </a>
  ) : (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground" data-slot="feature-phase">
      <StatusGlyph status={phase.status} label={STATUS_LABEL[phase.status]} />
      {closed ? "Closed" : rev && phase.kind === "approved" ? `Approved, revision ${rev.revision}` : phase.word}
    </span>
  );
  // FCD-11: what waits on you stays in the header, so a closed drawer never hides the ask
  const waitingLink = otherWaiting.length > 0 && (
    <a className={GHOST_SM} href={runHref(otherWaiting[0]!)} data-slot="feature-waiting" style={{ color: "var(--attention)" }}>
      <StatusGlyph status="needs-input" /><span className="run-wide">{otherWaiting.length === 1 ? "A run is waiting on you" : `${otherWaiting.length} runs are waiting on you`}</span><span className="hidden @max-[860px]:inline">{otherWaiting.length === 1 ? "Waiting on you" : `${otherWaiting.length} waiting`}</span>
    </a>
  );
  // HOW-116 (HOW-114's carried comment): at 1024px the panel is a closed drawer, so a disabled
  // Approve says how many problems there are and, pressed, opens the drawer at the Approval section
  const problemWords = `${liveProblems.length} ${liveProblems.length === 1 ? "problem" : "problems"} to fix`;
  const openAtApproval = () => {
    drawer.setOpen(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-slot="approval-section"]')?.scrollIntoView({ block: "start" }));
  };
  const toPanel = narrow && liveProblems.length > 0 && !canApprove;
  const primary = tab === "plan" && !closed ? (
    <Tooltip content={liveProblems.length > 0 ? (narrow ? `${problemWords}: open the panel` : `${problemWords}: they are listed in the panel`) : conflict ? "Reload first: this drawing changed in another tab" : `Freeze the bound boxes and links as revision ${nextRevision}`}>
      {toPanel ? (
        <Button data-slot="approve" aria-disabled="true" data-off="" aria-label={`Approve revision ${nextRevision}: ${problemWords}, open the panel`} onClick={openAtApproval}>Approve revision {nextRevision}</Button>
      ) : (
        <Button data-slot="approve" disabled={!canApprove} loading={approving} onClick={() => { if (liveGaps.length > 0 || levels) setConfirming(true); else void approve(); }}>Approve revision {nextRevision}</Button>
      )}
    </Tooltip>
  ) : null;
  // HOW-122: Approve keeps the one primary on Plan, so Start a run is outline there and primary on Build
  const startRun = closed ? null : canStart ? (
    <Tooltip content="Start one run for this feature">
      <a className={primary ? OUTLINE_SM : START_PRIMARY} href={startHref} data-slot="start-run" aria-label="Start a run"><Play aria-hidden /><span className={START_LABEL}>Start a run</span></a>
    </Tooltip>
  ) : (
    <Tooltip content="Approve the drawing first">
      <Button data-slot="start-run" variant={primary ? "outline" : undefined} size="sm" disabled aria-label="Start a run"><Play aria-hidden /><span className={START_LABEL}>Start a run</span></Button>
    </Tooltip>
  );
  // HOW-126: beside Approve on Plan, secondary — the operator's own question, never an alarm
  const questionButton = tab === "plan" && !closed ? (
    <Tooltip content={copilotBlocked ? "The co-pilot is stopped: see the co-pilot panel" : copilotThinking ? "The co-pilot is thinking" : copilotAsk ? "Ask it to look at the drawing again" : "One question at a time about your drawing"}>
      <Button variant="outline" size="sm" data-slot="question-drawing" aria-label="Question my drawing" loading={copilotSending || copilotThinking} disabled={!canQuestion} onClick={() => void askCopilot()}>
        {!(copilotSending || copilotThinking) && <Sparkles aria-hidden />}<span className={START_LABEL}>Question my drawing</span>
      </Button>
    </Tooltip>
  ) : null;
  const more = (
    <Menu
      label="More feature actions"
      trigger={<Button variant="ghost" size="icon" aria-label="More feature actions"><MoreHorizontal /></Button>}
      items={[
        // HOW-116: Review's secondary actions (FCD-1: Export ADR is under More, never primary)
        ...(tab === "review" && rev ? [
          { label: exporting ? "Exporting the ADR…" : "Export ADR (markdown and picture)", onSelect: () => void exportAdr(), disabled: exporting },
          { label: "Present", onSelect: enterPresent, disabled: !where },
        ] : []),
        closed ? { label: "Reopen this feature", onSelect: () => void setClosed(false) } : { label: "Close this feature", onSelect: () => void setClosed(true) },
      ]}
    />
  );
  const panelToggle = narrow && (
    <Button ref={panelButton} variant="outline" size="sm" aria-pressed={drawer.open} aria-label={drawer.open ? "Hide the panel" : "Show the panel"} onClick={drawer.toggle}>
      <PanelRight />Panel<Kbd keys="mod+i" decorative className="run-wide" />
    </Button>
  );

  const planNotice = (
    <>
      {conflict && <ConflictNotice drawing={autosave.current?.latest() ?? null} featureName={view.state.name} onReload={() => { setBase(null); void loadPlan(); }} />}
      {kept && !conflict && (
        <KeptNotice
          onRestore={async () => {
            const k = kept;
            setKept(null);
            forgetKeptCopy(id);
            // HOW-119: the kept copy saves on top of what the server has NOW — an edit made since
            // the page opened has moved it past `planLoad.hash`, and that stale base was a false
            // "changed in another tab" on the next save
            const hash = (await flush()) ?? (planLoad.kind === "ready" ? planLoad.hash : null);
            setBase(null);
            setPlanLoad({ kind: "ready", hash, scene: { elements: k.elements, files: k.files as CanvasScene["files"] } });
            setPlanKey((n) => n + 1);
          }}
          onDiscard={() => { setKept(null); forgetKeptCopy(id); }}
        />
      )}
      {approveError && <p role="alert" className="m-0 text-sm text-foreground" data-slot="approve-error">{approveError}</p>}
    </>
  );
  const planStatus = <PlanStatus view={view} selectedSlice={selectedSlice} onSelectSlice={setSelectedSlice} onChanged={reload} />;
  const panel = tab === "plan"
    ? <PlanPanel view={view} scene={planLoad.kind === "ready" ? liveScene : null} selection={selection} api={api} flush={flush} onChanged={reload} bindRequest={bindRequest} readOnly={closed} notice={<>{planStatus}{planNotice}</>} />
    : tab === "build" ? <BuildPanel view={view} notice={planStatus} />
    : <ReviewLenses view={view} where={where ?? null} rev={rev ?? null} proof={proof} onShowBox={(b) => reviewApi?.scrollTo(b.element_id)} onChanged={reload}
        emptyWhere={<Hint>Nothing to review yet: approve the drawing, and once its runs finish, Review shows where the work sits on it.</Hint>} />;
  const panelName = tab === "plan" ? "Plan" : tab === "build" ? "Build" : "Review";

  // HOW-124: the co-pilot beside the Plan panel; the scene is null until the drawing has loaded
  const panelCard = copilotCard && !cardTarget ? copilotCard
    : copilotAsk && closedSeq === copilotAsk.seq ? <Button variant="outline" size="sm" data-slot="copilot-reopen" onClick={() => setClosedSeq(null)}><Sparkles aria-hidden />Show the co-pilot's question</Button>
    : null;
  const copilotPanel = tab === "plan" ? <CopilotPanel gaps={liveGaps} scene={planLoad.kind === "ready" ? liveScene : null} selected={gapKind} onSelect={selectGapKind} copilot={copilot} card={panelCard} onRetry={() => void retryCopilot()} understanding={understanding} boxes={view?.state.boxes ?? NO_BOXES} decisions={view?.state.decisions ?? NO_DECISIONS} onPin={closed ? undefined : pinFromCopilot} /> : null;
  const openGaps = gapCounts(liveGaps);
  const approveConfirm = (
    <Dialog
      open={confirming}
      onClose={() => setConfirming(false)}
      title={`Approve revision ${nextRevision}?`}
      description={liveGaps.length > 0
        ? `The picture still has gaps.${levels ? " Your understanding is shown too." : ""} They are listed for your information; you can approve anyway.`
        : "Your understanding of the picture so far, for your information."}
    >
      {liveGaps.length > 0 && (
        <ul role="list" data-slot="approve-gaps" className="m-0 flex list-none flex-col gap-1 p-0 text-sm text-foreground">
          {PICTURE_KINDS.filter((k) => openGaps[k.kind] > 0).map((k) => (
            <li key={k.kind} className="flex justify-between gap-4"><span>{k.label}</span><span className="tabular-nums text-muted-foreground">{openGaps[k.kind]}</span></li>
          ))}
        </ul>
      )}
      {levels && (
        <div data-slot="approve-levels" className="flex flex-col gap-1 text-sm">
          <p className="m-0 text-foreground">{levels.headline}</p>
          <p className="m-0 text-muted-foreground">Lowest: {levels.lowest.join(", ")}</p>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" data-autofocus onClick={() => setConfirming(false)}>Back to the drawing</Button>
        <Button size="sm" data-slot="approve-anyway" onClick={() => { setConfirming(false); void approve(); }}>Approve revision {nextRevision}</Button>
      </div>
    </Dialog>
  );

  let canvas: React.ReactNode;
  if (tab === "plan") {
    canvas = planLoad.kind === "loading" ? <CanvasSkeleton />
      : planLoad.kind === "unreadable" ? <Unreadable load={planLoad} onOpenPrevious={() => { setBase(planLoad.unreadable); void loadPlan(planLoad.previous); }} />
      : planLoad.kind === "error" ? <div className="flex flex-1 items-center justify-center p-6"><EmptyState title="Could not load the drawing" actions={<Button variant="outline" onClick={() => void loadPlan()}>Retry</Button>}><span role="alert">{planLoad.message}</span></EmptyState></div>
      : <Canvas key={`plan-${planKey}`} initialScene={planReturn?.load === planLoad ? planReturn.scene : planLoad.scene} readOnly={closed} onSceneChange={onSceneChange} onSelection={setSelection} onReady={setApi} onBindKey={requestBind} outlines={planCanvasOutlines} marks={planMarks} />;
  } else if (tab === "review") {
    canvas = approved === null
      ? <div className="flex flex-1 items-center justify-center p-6" data-slot="review-empty"><EmptyState title="Nothing approved yet">Approve the drawing on Plan; once its runs finish, Review shows where the work sits on it.</EmptyState></div>
      : buildLoad.kind === "loading" ? <CanvasSkeleton />
      : buildLoad.kind === "ready" ? <Canvas key={`review-${approved}`} initialScene={buildLoad.scene} readOnly fit overlay={lens?.overlay ?? NO_ITEMS} marks={lens?.marks ?? NO_MARKS} onReady={setReviewApi} />
      : <div className="flex flex-1 items-center justify-center p-6"><EmptyState title="The approved drawing cannot be read"><span role="alert">{buildLoad.kind === "unreadable" ? buildLoad.reason : buildLoad.message}</span></EmptyState></div>;
  } else {
    canvas = approved === null
      ? <div className="flex flex-1 items-center justify-center p-6" data-slot="build-empty"><EmptyState title="Nothing approved yet">Bind boxes and links on Plan, then Approve, and each box's runs show here.</EmptyState></div>
      : buildLoad.kind === "loading" ? <CanvasSkeleton />
      : buildLoad.kind === "ready" ? <Canvas key={`build-${approved}`} initialScene={buildLoad.scene} readOnly overlay={overlay} outlines={buildOutlines} />
      : <div className="flex flex-1 items-center justify-center p-6"><EmptyState title="The approved drawing cannot be read"><span role="alert">{buildLoad.kind === "unreadable" ? buildLoad.reason : buildLoad.message}</span></EmptyState></div>;
  }

  return (
    <div ref={page} data-screen="feature" data-tab={tab} data-panel={narrow ? "drawer" : "side"} className="runview">
      <div className="thread-col @container">
        {!focus && (
          <header className="run-head">
            <span className="flex shrink-0">
              <Tooltip content="Back to Features" side="bottom">
                <a className={GHOST_ICON} href="/features" aria-label="Back to Features"><ArrowLeft /></a>
              </Tooltip>
            </span>
            {/* the name never collapses to nothing; inline, because howdah.css's unlayered `.run-head h1` sets min-width: 0 and no utility beats it */}
            <h1 className="text-xl font-semibold" style={{ minWidth: "10ch" }}><Truncate>{view.state.name}</Truncate></h1>
            {headStatus}
            {tab === "plan" && !closed && <SaveStatus state={save} onRetry={() => void autosave.current?.retry()} />}
            {waitingLink}
            {/* HOW-159: the live strip; it is the first thing to give way (howdah.css `.run-head-strip`) */}
            <span className="run-head-strip"><LiveStrip /></span>
            <Toolbar label="Feature actions" className="run-head-actions">
              {startRun}
              {questionButton}
              {primary}
              {panelToggle}
              <Tooltip content={<span className="inline-flex items-center gap-2">Focus the pane <Kbd keys="f" /></span>} side="bottom" align="end">
                <Button variant="ghost" size="sm" aria-pressed={false} aria-label="Focus the pane" onClick={() => setFocus(true)}><Maximize2 /><span className={START_LABEL}>Focus</span></Button>
              </Tooltip>
              {more}
            </Toolbar>
          </header>
        )}
        <div className="run-tabs flex items-center gap-3">
          <Tabs label="Feature" panel="feature-pane" value={tab} onValueChange={(v) => setTab(v as FeatureTab)} items={TABS} />
          {focus && (
            <div className="ml-auto flex min-w-0 items-center gap-2" data-slot="feature-focus-bar">
              <Truncate className="text-sm text-muted-foreground">{view.state.name}</Truncate>
              {headStatus}
              {waitingLink}
              {present
                ? <Button variant="outline" size="sm" aria-pressed aria-label="Leave Present" onClick={leavePresent}><Minimize2 />Leave Present<Kbd keys="escape" decorative /></Button>
                : <Button variant="outline" size="sm" aria-pressed aria-label="Leave focus" onClick={() => setFocus(false)}><Minimize2 />Leave focus<Kbd keys="f" decorative /></Button>}
            </div>
          )}
        </div>
        <div className="run-body" {...tabPanelProps("feature-pane", tab)}>
          <div className="flex min-h-0 min-w-0 flex-1">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-slot="canvas-region" data-present={present ? "true" : undefined}>
              {canvas}
              {/* HOW-116 (S3 point 1): the untagged figure, always on, below the picture — never in the drawer */}
              {tab === "review" && where && approved !== null && finishedCount === 0 && (
                <p className="m-0 flex-none border-t border-border px-3 py-2 text-sm text-muted-foreground" data-slot="review-nothing-yet">
                  Nothing to compare yet: no run has finished.{where.stillBuilding > 0 ? ` ${where.stillBuilding === 1 ? "1 run is" : `${where.stillBuilding} runs are`} still building.` : ""}
                </p>
              )}
              {tab === "review" && where && <UntaggedBand where={where} present={present} />}
              {tab === "review" && present && <PresentLine steps={steps} at={presentAt} />}
            </div>
            {!narrow && !focus && (
              <ScrollPane label={`${panelName} panel`} data-slot="feature-panel" className="w-[320px] flex-none border-l border-border">
                <div className="flex flex-col gap-5 px-4 pb-8 pt-4">{panel}{!copilotBeside && copilotPanel}</div>
              </ScrollPane>
            )}
            {!narrow && !focus && copilotBeside && copilotPanel && (
              <ScrollPane label="Co-pilot" data-slot="copilot-column" className="w-[300px] flex-none border-l border-border">
                <div className="flex flex-col gap-5 px-4 pb-8 pt-4">{copilotPanel}</div>
              </ScrollPane>
            )}
          </div>
        </div>
      </div>
      {narrow && (
        <Drawer open={drawer.open && !focus} onClose={drawer.close} label={`${panelName} panel`} title={panelName} returnFocus={panelButton} resizeKey="howdah.feature.panel">
          {panel}
          {copilotPanel}
        </Drawer>
      )}
      {approveConfirm}
    </div>
  );
}

/** a feature id the route can hand over: anything else is a 404 from the server, said in words */
export const featureRoute = (path: string): string | null => {
  const m = path.match(/^\/features\/([^/]+)$/);
  return m ? decodeURIComponent(m[1]!) : null;
};
