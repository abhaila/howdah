/**
 * Attention (shaping A7, OV-10): a step needing input raises an OS notification and a
 * Slack DM — not only a UI state. Two durability rules:
 *
 *   1. Pending attention is a FILE, written before any notifier runs. A harness killed
 *      between raising and notifying leaves the record on disk; the watchdog (an interval
 *      job OUTSIDE this process) finds it and the notification still arrives.
 *   2. Notification text carries the wait duration and a deep link to the exact ask
 *      (design review: `run/:id#needs-input` with the control focused) — the reader acts
 *      from the notification, they don't go hunting.
 *
 * The heartbeat file is the watchdog's liveness signal: the engine touches it on a timer;
 * a stale heartbeat with a dead pid IS an attention event ("the harness died").
 *
 * HOW-20 added the third rule, the one that makes the first two bearable: a notification is
 * raised for a SITUATION, not for every event that mentions it.
 *
 *   3. One ring per situation. Re-raising an id that is already on disk rewrites the record
 *      (durability is unchanged) but does not ring again inside a short cooldown — the
 *      executor's permission ask and the park that follows it are one situation. And a
 *      record whose run stopped needing a human is resolved by the watchdog rather than
 *      re-rung forever; see engine/attention-inbox.ts for who answers that question.
 *
 * HOW-94 added the fourth, because the D18 deferral (engine/viewer-presence.ts) swallowed
 * every reminder while a viewer tab stayed open:
 *
 *   4. Only the FIRST ring of a record may be left to the viewer. A reminder (any ring of a
 *      record that already rang) always goes through the OS. And a first ring left to the
 *      viewer must be ACKNOWLEDGED by it (`acknowledge`, POST /api/attention/ack) within
 *      VIEWER_ACK_MS, or `reRaise` treats it as missed and the OS rings it. A record nobody
 *      has acknowledged after SLACK_ESCALATE_AFTER_MS is escalated to the Slack webhook
 *      (`escalate`, driven by watchdog/check.ts so it survives kill -9). Records are written
 *      temp-then-rename (engine/atomic-write.ts) and `pending()` skips a torn one.
 *
 * HOW-142: the OS ring is one interface with a backend per platform (`notifierBackend`): macOS
 * keeps terminal-notifier / osascript, Linux rings through `notify-send` when it is on PATH.
 * With no backend the notifier answers `"unavailable"` — it spawns nothing and does not throw —
 * and a ring EVERY notifier could not make is not stamped, so the record stays undelivered for
 * the viewer's browser notification, the Slack escalation, and the first tick after a notifier
 * is installed. `doctor` and Settings report the missing notifier (`notifierStatus`).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { howdahHome, loadConfig } from "../config/config";
import { writeFileAtomic } from "./atomic-write";
import { readPresence, viewerDelivers, type ViewerPresence } from "./viewer-presence";
import { isPageScoped } from "../core/page-scope";

export interface AttentionRecord {
  id: string; // `${run}:${node}:${visit}`
  run: string;
  node: string;
  visit: number;
  reason: string;
  raised_at: string;
  deep_link: string;
  /** stamped after a notifier successfully fired; absent = never delivered */
  notified_at?: string;
  /**
   * `viewer` when the OS banner was skipped because an open viewer announces the ask itself
   * (HOW-68 D18, engine/viewer-presence.ts). It still counts as notified — the browser's
   * notification is the delivery — but `reRaise` re-opens it when the viewer has not
   * acknowledged it within VIEWER_ACK_MS (HOW-94), so the watchdog rings through the OS path.
   *
   * `suppressed` when every notifier deliberately posted nothing because notifications are off
   * in this process (HOW-106, `notificationsOff`). The ring is still RECORDED and stamped, so a
   * test can assert it and the watchdog treats it as delivered under the usual re-ring timer.
   */
  notified_via?: "viewer" | "suppressed";
  /**
   * HOW-94: when an open viewer told the server it SHOWED this record (POST
   * /api/attention/ack). It cancels the missed-viewer re-ring and the Slack escalation; it
   * does not cancel the OS reminders, which always ring.
   */
  acknowledged_at?: string;
  /** HOW-94: when the record was escalated to Slack; absent = never posted there */
  escalated_at?: string;
  /**
   * HOW-125 (D4): the raising graph declared this park page-scoped — durable (this record is
   * still written first) but quiet. Stamped at raise from the logged `attention-raised`; read
   * only through core/page-scope.ts isPageScoped: `notify` never rings it, `reRaise` never
   * makes it due, `escalate` never posts it, and the inbox (engine/attention-inbox.ts) skips it.
   */
  page_scoped?: true;
}

export interface Notification {
  title: string;
  body: string;
  link: string;
  /**
   * HOW-94: a ring of a record that has rung before. A reminder exists because the first ring
   * was not acted on, so it is never left to the viewer — the browser does not notify twice
   * for one ask, and an open tab is no proof anyone is in front of it.
   */
  reminder?: boolean;
}

/** where the viewer lives when nothing at all says otherwise — the base of every deep link */
export const DEFAULT_VIEWER_BASE = "http://localhost:4711";

/**
 * A notifier delivers, says it LEFT the delivery to the open viewer (`"viewer"`), says it
 * posted nothing on purpose because notifications are off here (`"suppressed"`, HOW-106), or
 * says this machine has nothing to post with (`"unavailable"`, HOW-142: Linux with no
 * `notify-send`). Anything else it cannot do is a throw, which leaves the record undelivered
 * for the watchdog.
 */
export type NotifierResult = void | "viewer" | "suppressed" | "unavailable";
export type Notifier = (n: Notification) => Promise<NotifierResult>;

/**
 * HOW-106: whether this process must post NO operating-system notification. A stub run
 * (`HOWDAH_STUB`) is a test or a dry run by definition — `bun test` was ringing the operator's
 * desktop with "agent executor not built yet" on every run, including every `verify:run` inside
 * a Howdah run — and false alerts train the operator to ignore real ones. `HOWDAH_NOTIFY=off`
 * is the explicit switch for every other case. Read per call, never at import, so one process
 * (a test file) can flip it between cases.
 */
export function notificationsOff(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.HOWDAH_STUB || env.HOWDAH_NOTIFY?.toLowerCase() === "off";
}

/**
 * The macOS ring. A notification whose whole point is its deep link must be CLICKABLE
 * (HOW-20): `osascript -e 'display notification'` posts the banner as Script Editor, so
 * clicking it opens Script Editor — the reader is told a run needs them and then handed a
 * blank AppleScript window. `terminal-notifier -open <url>` opens the run instead.
 *
 * It is not installable from here, so this degrades rather than depends: with no click-capable
 * deliverer on PATH we still ring through osascript, with the URL spelled out in the body so
 * the reader can get there by hand. Either way the escaping guard stays — a reason with a
 * quote in it must not break the AppleScript (or the argv).
 */
export function notifierArgv(n: Notification, deliverer: string | null, sound = false): string[] {
  const esc = (s: string) => s.replace(/["\\]/g, "");
  if (deliverer)
    return [deliverer, "-title", esc(n.title), "-message", esc(n.body), "-open", n.link, ...(sound ? ["-sound", OS_SOUND] : [])];
  return [
    "osascript",
    "-e",
    `display notification "${esc(`${n.body} — ${n.link}`)}" with title "${esc(n.title)}"${sound ? ` sound name "${OS_SOUND}"` : ""}`,
  ];
}

/**
 * The one system sound the OS path may play, and only when the operator turned sound on
 * (D19). "Tink" is macOS's shortest and softest; "Glass" was a second, louder jingle beside
 * the viewer's own.
 */
export const OS_SOUND = "Tink";

/** what makes the OS banner clickable, and the one line that installs it — doctor and Settings say the same */
export const CLICKABLE_NOTIFIER = "terminal-notifier";
export const CLICKABLE_NOTIFIER_FIX = "brew install terminal-notifier";

/** HOW-142: the Linux deliverer (libnotify's CLI), and the one line that installs it */
export const LINUX_NOTIFIER = "notify-send";
export const LINUX_NOTIFIER_FIX = "sudo apt install libnotify-bin";

type Which = (bin: string) => string | null;
const realWhich: Which = (b) => Bun.which(b);

/**
 * HOW-142: which deliverer this machine rings through. One decision, read by the notifier
 * itself and by `notifierStatus`, so what doctor reports is what a ring does.
 */
export type NotifierBackend =
  | { kind: "macos-clickable"; path: string }
  | { kind: "macos-osascript" }
  | { kind: "linux-notify-send"; path: string }
  | { kind: "none" };

export function notifierBackend(platform: string = process.platform, which: Which = realWhich): NotifierBackend {
  if (platform === "darwin") {
    const path = which(CLICKABLE_NOTIFIER);
    return path ? { kind: "macos-clickable", path } : { kind: "macos-osascript" };
  }
  if (platform === "linux") {
    const path = which(LINUX_NOTIFIER);
    return path ? { kind: "linux-notify-send", path } : { kind: "none" };
  }
  return { kind: "none" };
}

/**
 * HOW-142: the Linux ring. An argv, never a shell line. `notify-send` cannot open a URL without
 * blocking on the notification (`--wait`/`--action`), so the link is spelled out in the body,
 * as the osascript fallback does. Notification servers may parse the BODY as markup, so the
 * reason's `&`, `<` and `>` are escaped; the summary is plain text. `--` ends the options, so
 * a title can never be read as one. No sound: the server owns that.
 */
export function linuxNotifierArgv(n: Notification): string[] {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [LINUX_NOTIFIER, "--app-name=Howdah", "--", n.title, `${esc(n.body)}\n${n.link}`];
}

export interface NotifierStatus {
  /** HOW-142: which platform's notifier this describes */
  os: "macos" | "linux" | "other";
  /** HOW-142: an OS notification can be posted at all; false = only an open viewer's browser notification rings */
  available: boolean;
  /** `terminal-notifier` is on PATH: the banner is Howdah's and opens the ask when clicked */
  clickable: boolean;
  /** the deliverer's path, or null when there is none (macOS then falls back to `osascript`) */
  path: string | null;
  /** one sentence saying which banner the operator gets */
  detail: string;
  /** the command that fixes it; absent when there is nothing to fix */
  fix?: string;
}

/** Pure over `which` and the platform, so doctor, the settings route and their tests share one sentence. */
export function notifierStatus(which: Which = realWhich, platform: string = process.platform): NotifierStatus {
  const backend = notifierBackend(platform, which);
  switch (backend.kind) {
    case "macos-clickable":
      return { os: "macos", available: true, clickable: true, path: backend.path, detail: `${CLICKABLE_NOTIFIER} — with no viewer open, the banner opens the ask when clicked` };
    case "macos-osascript":
      return {
        os: "macos",
        available: true,
        clickable: false,
        path: null,
        detail: `${CLICKABLE_NOTIFIER} is not installed — with no viewer open, the banner arrives as “Script Editor” and cannot be clicked`,
        fix: CLICKABLE_NOTIFIER_FIX,
      };
    case "linux-notify-send":
      return { os: "linux", available: true, clickable: false, path: backend.path, detail: `${LINUX_NOTIFIER} — with no viewer open, the notification names the run and spells out its link` };
    case "none":
      return platform === "linux"
        ? {
            os: "linux",
            available: false,
            clickable: false,
            path: null,
            detail: `${LINUX_NOTIFIER} (your distribution's libnotify package) is not installed — no system notification is sent, and only an open viewer's browser notification rings`,
            fix: LINUX_NOTIFIER_FIX,
          }
        : { os: "other", available: false, clickable: false, path: null, detail: `no system notifier on ${platform} — only an open viewer's browser notification rings` };
  }
}

/**
 * Where the viewer lives, for a process that was not told (the CLI, the watchdog, an
 * executor): `HOWDAH_PORT` if this process has it, else where a viewer last said it was
 * (viewer.json — launchd's watchdog has no HOWDAH_PORT), else the default. Deep links used to
 * say :4711 whatever port the viewer was actually on.
 */
export function resolveViewerBase(home: string, env: Record<string, string | undefined> = process.env, presence: ViewerPresence | null = readPresence(home)): string {
  const port = Number(env.HOWDAH_PORT);
  if (env.HOWDAH_PORT && Number.isInteger(port) && port > 0) return `http://localhost:${port}`;
  if (presence?.base && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(presence.base)) return presence.base;
  return DEFAULT_VIEWER_BASE;
}


/**
 * Silent unless the operator asked for sound (HOW-68): the banner is the notification, and
 * the same `chime` setting that governs the viewer's sound governs this one, so "off" means
 * off everywhere. An unreadable config is silence, never a reason not to deliver the banner.
 *
 * D18: and it does not ring at all while an open viewer will announce the ask itself — see
 * engine/viewer-presence.ts. It returns `"viewer"` then, so the record can say who was trusted
 * with the delivery. `spawn` is injectable so the decision is testable without a banner.
 * HOW-94: only a FIRST ring may be left to the viewer; a reminder always rings here.
 *
 * HOW-106: and it spawns nothing while `notificationsOff()` — it returns `"suppressed"` so the
 * record still says it rang. This is the ONE place a banner is posted, and every call site
 * (the CLI's park and runner-lock rings, the watchdog, the claude/codex executors) shares
 * `osNotifier`, so the switch needs no help from them.
 *
 * HOW-142: the deliverer is the platform's (`notifierBackend`). With none it returns
 * `"unavailable"`: nothing is spawned — never a macOS binary on Linux — and nothing throws.
 */
export function makeOsNotifier(opts: {
  home?: string;
  clock?: () => Date;
  spawn?: (argv: string[]) => void;
  which?: (bin: string) => string | null;
  /** default: `process.env`, read at CALL time */
  env?: Record<string, string | undefined>;
  /** HOW-142: default `process.platform` */
  platform?: string;
} = {}): Notifier {
  return async (n) => {
    const home = opts.home ?? howdahHome();
    if (!n.reminder && viewerDelivers(readPresence(home), opts.clock?.() ?? new Date())) return "viewer";
    if (notificationsOff(opts.env ?? process.env)) return "suppressed";
    const backend = notifierBackend(opts.platform ?? process.platform, opts.which ?? realWhich);
    if (backend.kind === "none") return "unavailable";
    let argv: string[];
    if (backend.kind === "linux-notify-send") argv = linuxNotifierArgv(n);
    else {
      let sound = false;
      try { sound = loadConfig(home).chime === true; } catch { /* deliver silently */ }
      argv = notifierArgv(n, backend.kind === "macos-clickable" ? backend.path : null, sound);
    }
    (opts.spawn ?? ((a: string[]) => void Bun.spawnSync(a)))(argv);
  };
}

export const osNotifier: Notifier = makeOsNotifier();

/**
 * The escalation step (HOW-94): one POST to the operator's Slack incoming webhook
 * (config.json `slackWebhook`, set in Settings). It is not in any first-ring notifier list —
 * watchdog/check.ts calls it through `AttentionCenter.escalate` for records nobody has
 * acknowledged. A non-2xx answer THROWS, so the record stays unescalated and the next tick
 * retries; notifications off (HOW-106) posts nothing and says so.
 */
export const slackNotifier = (
  webhookUrl: string,
  opts: { fetch?: typeof fetch; env?: Record<string, string | undefined> } = {},
): Notifier => async (n) => {
  if (notificationsOff(opts.env ?? process.env)) return "suppressed";
  const res = await (opts.fetch ?? fetch)(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: `*${n.title}*\n${n.body}\n${n.link}` }),
  });
  if (!res.ok) throw new Error(`Slack webhook answered ${res.status}`);
};

export function formatWait(sinceIso: string, now: Date): string {
  const ms = Math.max(0, now.getTime() - new Date(sinceIso).getTime());
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `waiting ${m}m`;
  return `waiting ${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Two raises of the SAME id inside this window are one situation, and ring once (HOW-20):
 * the claude/codex executor raises `run:node:visit` when a tool needs permission, and the
 * park that follows raises the very same id seconds later. The second write still happens —
 * durability is never traded for quiet — only the second ring is skipped.
 */
export const NOTIFY_COOLDOWN_MS = 10 * 60_000;

/**
 * HOW-94: a first ring left to the viewer must be acknowledged inside this window. The viewer
 * polls the inbox every 5s and acknowledges on the poll that announced it, so a minute is
 * twelve chances; past it, nobody showed the ask and the OS rings it.
 */
export const VIEWER_ACK_MS = 60_000;

/** HOW-94: a record nobody has acknowledged for this long is escalated to Slack, once */
export const SLACK_ESCALATE_AFTER_MS = 15 * 60_000;


/**
 * Nodes that name the HARNESS itself rather than a node of some run — `howdah:__harness__:1`,
 * raised by watchdog/check.ts when the heartbeat goes stale with a dead pid.
 *
 * There is no run behind them, which decides two things. Nobody can judge them from a run log
 * (engine/attention-inbox.ts leaves them to the heartbeat), and `/run/howdah#needs-input` is
 * NOT a page: the run view renders "No run howdah — nothing was written to its log, so it
 * probably failed to start". Since HOW-20 made the banner clickable, the one notification
 * whose fix is `howdah up` would open a page asserting a launch failure — the same dead-end
 * click the ticket reports. So a runless record links at the inbox, which does list it.
 */
export const RUNLESS_NODES: ReadonlySet<string> = new Set(["__harness__"]);

export class AttentionCenter {
  constructor(
    readonly dir: string,
    private readonly notifiers: Notifier[],
    private readonly opts: {
      viewerBase?: string;
      clock?: () => Date;
      notifyCooldownMs?: number;
    } = {},
  ) {
    mkdirSync(dir, { recursive: true });
  }

  private now(): Date {
    return this.opts.clock?.() ?? new Date();
  }

  private viewerBase(): string {
    // the attention dir is `$HOWDAH_HOME/attention`, so its parent is the home viewer.json is in
    return this.opts.viewerBase ?? resolveViewerBase(dirname(this.dir));
  }

  private path(id: string): string {
    return join(this.dir, `${id.replace(/[^\w.-]/g, "_")}.json`);
  }

  /**
   * Durable-first: the record hits disk BEFORE any notifier runs.
   *
   * An id already on disk keeps its original `raised_at` — re-raising must not restart the
   * wait clock, or the operator is told a two-hour-old ask arrived "just now". The reason and
   * the link are rewritten (the later raise knows more: `park: no matching edge` says more
   * than `Bash needs permission`), and the ring is skipped inside NOTIFY_COOLDOWN_MS.
   */
  async raise(input: { run: string; node: string; visit: number; reason: string; page_scoped?: boolean }): Promise<AttentionRecord> {
    const id = `${input.run}:${input.node}:${input.visit}`;
    const prior = this.read(id);
    const { page_scoped, ...fields } = input;
    const record: AttentionRecord = {
      id,
      ...fields,
      // HOW-125 (D4): from THIS raise, never inherited — a later ringing park on the same
      // step@visit (graph-changed) must ring even though the question before it was quiet
      ...(page_scoped === true ? { page_scoped: true as const } : {}),
      raised_at: prior?.raised_at ?? this.now().toISOString(),
      deep_link: RUNLESS_NODES.has(input.node)
        ? `${this.viewerBase()}/attention` // no /run/howdah exists to land on; see RUNLESS_NODES
        : `${this.viewerBase()}/run/${input.run}#needs-input`,
      ...(prior?.notified_at ? { notified_at: prior.notified_at } : {}),
      ...(prior?.notified_via ? { notified_via: prior.notified_via } : {}),
      ...(prior?.acknowledged_at ? { acknowledged_at: prior.acknowledged_at } : {}),
      ...(prior?.escalated_at ? { escalated_at: prior.escalated_at } : {}),
    };
    this.write(record);
    const cooldown = this.opts.notifyCooldownMs ?? NOTIFY_COOLDOWN_MS;
    const rang = prior?.notified_at ? this.now().getTime() - new Date(prior.notified_at).getTime() : Infinity;
    // HOW-125 (D4): a page-scoped record is durable, never rung
    if (rang >= cooldown && !isPageScoped(record)) await this.notify(record);
    return record;
  }

  /**
   * Notify (or re-notify) pending records; stamps notified_at on success.
   *
   * This is what a notification is MEANT to look like (HOW-20): the title names the run AND
   * the node, because "Howdah needs you — implementation.plan" against six parked runs names
   * nothing; the body is the reason plus how long it has waited; and the link is handed to
   * every notifier, not only Slack — the whole point of the banner is that clicking it lands
   * on the ask.
   *
   * Given MORE THAN ONE record it delivers ONE notification that counts them and links the
   * inbox, instead of a banner per record (what the watchdog tick does with a backlog).
   *
   * Answers whether the records were stamped as rung — false when there was nothing to ring or
   * no notifier on this machine could post (HOW-142).
   */
  async notify(records: AttentionRecord | AttentionRecord[]): Promise<boolean> {
    // HOW-125 (D4): the one ring path never rings a page-scoped record, whoever hands it one
    const list = (Array.isArray(records) ? records : [records]).filter((r) => !isPageScoped(r));
    if (list.length === 0) return false;
    // HOW-94: a batch holding any record that has rung before is a reminder, and a reminder is
    // never left to the viewer (makeOsNotifier)
    const n: Notification = { ...this.message(list), ...(list.some((r) => !!r.notified_at) ? { reminder: true } : {}) };
    const results: NotifierResult[] = [];
    for (const fire of this.notifiers) results.push(await fire(n));
    // HOW-142: no notifier on this machine could post anything (Linux with no notify-send).
    // The ring did not happen, so it is NOT stamped: the record stays undelivered on disk and in
    // the inbox — the viewer's browser notification and the Slack escalation still carry it, and
    // the first watchdog tick after a notifier is installed rings it.
    if (results.length > 0 && results.every((r) => r === "unavailable")) return false;
    const suppressed = results.length > 0 && results.every((r) => r === "suppressed");
    const deferred = !suppressed && results.includes("viewer");
    // stamped only after every notifier returned: a throw above leaves the records
    // undelivered on disk, which is what makes the watchdog deliver them later.
    // A banner LEFT TO THE VIEWER counts as notified (D18) — the browser's notification is the
    // delivery — and says so, which is what lets reRaise take it back if nobody was there.
    // A ring every notifier SUPPRESSED (HOW-106) is stamped too and says so: it is due again
    // only after the re-notify window, when it is suppressed again under the same env.
    const at = this.now().toISOString();
    for (const r of list) {
      r.notified_at = at;
      if (suppressed) r.notified_via = "suppressed";
      else if (deferred) r.notified_via = "viewer";
      else delete r.notified_via;
      this.write(r);
    }
    return true;
  }

  /** the one wording of a ring — one record names itself, several are counted and link the inbox */
  private message(list: AttentionRecord[]): Notification {
    const first = list[0]!;
    const one = (r: AttentionRecord) => `${r.run} · ${r.node}`;
    return list.length === 1
      ? {
          title: `Howdah needs you — ${one(first)}`,
          body: `${first.reason} · ${formatWait(first.raised_at, this.now())}`,
          link: first.deep_link,
        }
      : {
          title: `Howdah needs you — ${list.length} runs`,
          body: list.map((r) => `${one(r)} · ${formatWait(r.raised_at, this.now())}`).join(", "),
          link: `${this.viewerBase()}/attention`,
        };
  }

  /**
   * Write a record atomically, keeping the acknowledgement and escalation stamps that landed
   * on disk meanwhile: the viewer's server acknowledges from ANOTHER process, and a ring
   * written from a copy read before that must not erase it.
   *
   * The read and the rename are not locked across processes, so an acknowledgement that lands
   * between them can still be lost. Accepted: the cost is one extra OS ring at the VIEWER_ACK_MS
   * check, the safe failure, and a stamp is never wrongly SET. A lock would add a stale-lock
   * failure mode to the path that must still ring after kill -9.
   */
  private write(r: AttentionRecord): void {
    const disk = this.read(r.id);
    if (disk?.acknowledged_at && !r.acknowledged_at) r.acknowledged_at = disk.acknowledged_at;
    if (disk?.escalated_at && !r.escalated_at) r.escalated_at = disk.escalated_at;
    writeFileAtomic(this.path(r.id), JSON.stringify(r, null, 2));
  }

  /**
   * HOW-94: an open viewer showed this record. Idempotent — the first acknowledgement's time
   * stands. False for an id with no record (answered and resolved meanwhile), which is not
   * an error: there is nothing left to acknowledge.
   */
  acknowledge(id: string): boolean {
    const r = this.read(id);
    if (!r) return false;
    if (r.acknowledged_at) return true;
    r.acknowledged_at = this.now().toISOString();
    this.write(r);
    return true;
  }

  /**
   * HOW-94: escalate every pending record nobody has acknowledged for `afterMs` — ONE message
   * for the lot, through `notifier` (the Slack webhook) — and stamp `escalated_at` so it is
   * posted once. A throw leaves them unstamped for the next tick. Returns the ids escalated.
   */
  async escalate(afterMs: number, notifier: Notifier): Promise<string[]> {
    const now = this.now().getTime();
    const list = this.pending().filter(
      (r) => !isPageScoped(r) && !r.acknowledged_at && !r.escalated_at && now - new Date(r.raised_at).getTime() >= afterMs,
    );
    if (list.length === 0) return [];
    const result = await notifier(this.message(list));
    if (result === "suppressed" || result === "unavailable") return [];
    const at = this.now().toISOString();
    for (const r of list) {
      r.escalated_at = at;
      this.write(r);
    }
    return list.map((r) => r.id);
  }

  private read(id: string): AttentionRecord | null {
    const path = this.path(id);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as AttentionRecord;
    } catch {
      return null; // a torn record is no record: re-raising rewrites it
    }
  }

  resolve(id: string): void {
    rmSync(this.path(id), { force: true });
  }

  pending(): AttentionRecord[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      // HOW-94: a torn record is skipped, not thrown — one bad file must not take down the
      // watchdog tick and the inbox for every other ask. The next raise rewrites it.
      .flatMap((f) => {
        try {
          const r = JSON.parse(readFileSync(join(this.dir, f), "utf8")) as AttentionRecord | null;
          return r && typeof r.id === "string" && typeof r.raised_at === "string" ? [r] : [];
        } catch {
          return [];
        }
      })
      // raised_at ties within a millisecond, and readdir order is the filesystem's (APFS sorts,
      // ext4 does not) — the id breaks the tie so the inbox reads the same everywhere
      .sort((a, b) => a.raised_at.localeCompare(b.raised_at) || a.id.localeCompare(b.id));
  }

  /**
   * Restart path (A7.2): everything never delivered, or delivered too long ago.
   *
   * `stillNeedsHuman` is asked FIRST, and a record it rejects is RESOLVED, not notified
   * (HOW-20): a run that finished hours ago, or whose ask was answered, was re-ringing every
   * thirty minutes forever because nothing on this path ever looked at the run again. The
   * predicate is injected rather than imported so this file keeps knowing nothing about runs
   * — watchdog/check.ts and the viewer both pass engine/attention-inbox.ts's one answer.
   *
   * It returns the still-due records WITHOUT ringing, so the caller decides how to deliver
   * them: one ring for one record, one coalesced ring for a backlog.
   */
  async reRaise(reNotifyAfterMs: number, stillNeeded?: (r: AttentionRecord) => boolean): Promise<AttentionRecord[]> {
    const now = this.now().getTime();
    const due: AttentionRecord[] = [];
    for (const r of this.pending()) {
      if (stillNeeded && !stillNeeded(r)) {
        this.resolve(r.id);
        continue;
      }
      // HOW-125 (D4): quiet by declaration — it waits on its page, never re-rung
      if (isPageScoped(r)) continue;
      // HOW-94: a ring left to the viewer that the viewer never acknowledged was shown by
      // nobody (an open tab beating is no proof — HOW-68's rule read it as one). It is due NOW,
      // and as a reminder it cannot be left to the viewer again, so it rings through the OS.
      const missed = r.notified_via === "viewer" && !!r.notified_at && !r.acknowledged_at
        && now - new Date(r.notified_at).getTime() >= VIEWER_ACK_MS;
      if (!r.notified_at || missed || now - new Date(r.notified_at).getTime() >= reNotifyAfterMs) due.push(r);
    }
    return due;
  }
}

// ---- heartbeat -------------------------------------------------------------------

export interface Heartbeat {
  pid: number;
  at: string;
}

export function writeHeartbeat(path: string, clock: () => Date = () => new Date(), pid = process.pid): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify({ pid, at: clock().toISOString() } satisfies Heartbeat));
}

export function readHeartbeat(path: string): Heartbeat | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Heartbeat;
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
