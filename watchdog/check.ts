#!/usr/bin/env bun
/**
 * Watchdog (shaping A7.2 / OV-10) — runs OUTSIDE the harness process, on an interval: a
 * launchd job on macOS (see howdah-watchdog.plist), a systemd user timer on Linux that
 * `howdah setup` installs (HOW-142, watchdog/systemd.ts). The harness dying is itself an
 * attention event.
 *
 * Each tick:
 *   1. Heartbeat stale AND its pid dead  → raise a durable "harness died" attention.
 *      Heartbeat back  → resolve that record: the harness returning is the answer to it,
 *      and nothing else ever cleared it (HOW-20). A FRESH heartbeat is the only thing that
 *      clears it — a tick that cannot prove the harness dead (recycled pid, torn heartbeat)
 *      has not proven it alive either, and must leave the record standing.
 *   2. Pending attention never delivered, or delivered longer than reNotifyAfterMs ago
 *      → (re-)notify. This is what makes `kill -9` with attention pending still ring:
 *      the record was written before the death; this process delivers it. A first ring left
 *      to the viewer and not acknowledged by it within VIEWER_ACK_MS is due here too (HOW-94).
 *   3. A record nobody has acknowledged after SLACK_ESCALATE_AFTER_MS, with a Slack webhook
 *      set in config.json → ONE Slack post for the lot, once (HOW-94). Slack lives HERE and in
 *      no first-ring notifier list (the CLI's, the executors') because escalation is about
 *      time passing, and only this process ticks every minute and survives the engine's
 *      kill -9. No webhook, nothing posted.
 *
 * What HOW-20 changed is step 2's arithmetic. It used to be "every pending record, every
 * thirty minutes, one banner each", which for six parked runs — two of them long finished —
 * is twelve banners an hour saying nothing the operator can act on. Now each record is first
 * asked whether its run still waits for a human (engine/attention-inbox.ts, the same answer
 * the viewer's inbox screen uses), stale ones are resolved instead of rung, and what remains
 * is delivered as ONE notification: "Howdah needs you — 3 runs", linking the inbox.
 *
 * Everything is injectable; the CLI entry wires real notifiers.
 */
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  AttentionCenter,
  osNotifier,
  pidAlive,
  readHeartbeat,
  SLACK_ESCALATE_AFTER_MS,
  slackNotifier,
  type Notifier,
} from "../engine/attention";
import { loadConfig } from "../config/config";
import { stillNeedsHuman } from "../engine/attention-inbox";

/** the id of the one record that is about the harness itself, not about a run */
const HARNESS_NODE = "__harness__";
const HARNESS_RECORD = `howdah:${HARNESS_NODE}:1`;

export interface CheckOpts {
  attentionDir: string;
  /** where run logs live, for the liveness probe; default: `runs/` beside the attention dir */
  runsDir?: string;
  heartbeatPath: string;
  notifiers: Notifier[];
  /** heartbeat older than this is stale */
  staleAfterMs?: number;
  /** re-notify pending attention after this long */
  reNotifyAfterMs?: number;
  clock?: () => Date;
  viewerBase?: string;
  /** HOW-94: the Slack incoming webhook to escalate to; absent or blank = no escalation */
  slackWebhook?: string | null;
  /** escalate a record nobody acknowledged after this long (default SLACK_ESCALATE_AFTER_MS) */
  escalateAfterMs?: number;
  /** injected for tests; default the global fetch */
  fetch?: typeof fetch;
  /** read for HOWDAH_STUB / HOWDAH_NOTIFY=off (HOW-106); default process.env */
  env?: Record<string, string | undefined>;
}

export interface CheckResult {
  harnessDead: boolean;
  notified: string[]; // attention ids (re-)delivered this tick
  /** records dropped because their run no longer waits for a human (HOW-20) */
  resolved: string[];
  /** records escalated to Slack this tick (HOW-94) */
  escalated: string[];
  /** why the Slack post failed this tick, if it did; the next tick retries */
  escalateError?: string;
}

export async function check(opts: CheckOpts): Promise<CheckResult> {
  const clock = opts.clock ?? (() => new Date());
  const center = new AttentionCenter(opts.attentionDir, opts.notifiers, { clock, viewerBase: opts.viewerBase });
  const runsDir = opts.runsDir ?? join(dirname(opts.attentionDir), "runs");
  const staleAfter = opts.staleAfterMs ?? 120_000;
  const reNotifyAfter = opts.reNotifyAfterMs ?? 30 * 60_000;

  // 1. harness liveness
  const hb = readHeartbeat(opts.heartbeatPath);
  const fresh = !!hb && clock().getTime() - new Date(hb.at).getTime() <= staleAfter;
  let harnessDead = false;
  const resolved: string[] = [];
  if (hb && !fresh && !pidAlive(hb.pid)) {
    harnessDead = true;
    const already = center.pending().some((r) => r.node === HARNESS_NODE);
    if (!already)
      await center.raise({
        run: "howdah",
        node: HARNESS_NODE,
        visit: 1,
        reason: `harness process ${hb.pid} is dead (heartbeat stale) — run \`howdah up\``,
      });
  } else if (fresh && center.pending().some((r) => r.node === HARNESS_NODE)) {
    // the harness is demonstrably back: the record it left behind has been answered, and
    // nothing else clears it — left alone it rings on every tick, forever (HOW-20)
    center.resolve(HARNESS_RECORD);
    resolved.push(HARNESS_RECORD);
  }

  // 2. drop what no longer needs a human, then deliver what does — as ONE notification
  const before = new Set(center.pending().map((r) => r.id));
  // the harness record is exempt from the log probe (engine/attention.ts RUNLESS_NODES) and so
  // survives this step by construction. Deliberate: it may only be resolved on PROOF that the
  // harness came BACK — the fresh-heartbeat branch above — never on a tick that merely failed
  // to prove it dead. A recycled pid or a torn heartbeat (from before writes were atomic) would
  // otherwise delete the only durable "the supervisor is down" record while it still is.
  const due = await center.reRaise(reNotifyAfter, (r) => stillNeedsHuman(runsDir, r));
  const after = new Set(center.pending().map((r) => r.id));
  for (const id of before) if (!after.has(id)) resolved.push(id);
  // HOW-142: with no notifier on this machine (Linux, no notify-send) nothing rang, and the
  // tick must not say it did; the records stay due
  const rang = due.length > 0 && (await center.notify(due));

  // 3. escalate what nobody has acknowledged (HOW-94). After step 2, so a record whose run
  // stopped waiting has already been resolved and is never posted.
  // A failed post is reported, never thrown: the records stay unescalated, the next tick
  // retries, and Slack being down must not cost the rest of this tick's result.
  const webhook = opts.slackWebhook?.trim();
  let escalated: string[] = [];
  let escalateError: string | undefined;
  if (webhook) {
    try {
      escalated = await center.escalate(opts.escalateAfterMs ?? SLACK_ESCALATE_AFTER_MS, slackNotifier(webhook, { fetch: opts.fetch, env: opts.env }));
    } catch (e) {
      escalateError = e instanceof Error ? e.message : String(e);
    }
  }
  return { harnessDead, notified: rang ? due.map((r) => r.id) : [], resolved, escalated, ...(escalateError ? { escalateError } : {}) };
}

/** one tick, as launchd (or `howdah watchdog`) runs it */
export async function main(): Promise<void> {
  const base = process.env.HOWDAH_HOME ?? join(homedir(), ".howdah");
  let slackWebhook: string | undefined;
  try { slackWebhook = loadConfig(base).slackWebhook ?? undefined; } catch { /* unreadable config: no escalation, the OS still rings */ }
  const result = await check({
    attentionDir: join(base, "attention"),
    runsDir: join(base, "runs"),
    heartbeatPath: join(base, "heartbeat.json"),
    notifiers: [osNotifier], // HOWDAH_STUB / HOWDAH_NOTIFY=off silence this ring inside osNotifier (HOW-106)
    // no viewerBase: AttentionCenter resolves it (HOWDAH_PORT, else where a viewer last said
    // it was) — launchd starts this with no HOWDAH_PORT, and :4711 was assumed regardless
    slackWebhook,
  });
  console.log(JSON.stringify(result));
}

if (import.meta.main) await main();
