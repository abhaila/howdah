/**
 * `feature:check-claim` — HOW-115 (R18, docs/designs/feature-canvas.md FC-4): plan-feature's
 * first step. A feature's plan has ONE way to start, `claimAndLaunchPlan` (web/feature.ts), which
 * the viewer's Approve and `bun cli/main.ts feature launch <id>` both call, and which appends
 * `plan-launch-claimed {run_id}` to the feature's log BEFORE it spawns. A raw
 * `bun cli/main.ts run plan-feature -i feature=…` skips that claim — a second way to launch, and
 * a second plan nobody accounted for — so this step parks it before anything is planned.
 *
 *   - `feature` empty (the optional input's default, every plan run without a feature): succeeds
 *     and publishes nothing, so plan-feature runs exactly as it did before HOW-115.
 *   - `feature` names a feature whose log holds a `plan-launch-claimed` naming THIS run's id:
 *     succeeds, publishes nothing, and says so in the thread.
 *   - anything else — no such feature, no claim, a claim naming another run, a value that is not
 *     a feature — fails `feature-unclaimed`, and the reason names `feature launch <id>`.
 *
 * The feature log is read here with log/write's `readLog` and folded by core/feature.ts, so the
 * engine stays free of web/. The feature is identified by `featureRunTag`, the same reader the
 * read model uses for every feature run.
 */
import { join } from "node:path";
import type { AttemptResult, Executor } from "../run";
import { readLog } from "../../log/write";
import type { FeatureEvent } from "../../log/feature-events";
import { FEATURE_CLAIM_BUILTIN, FEATURE_CLAIM_PRODUCES, FEATURE_CLAIM_READS, FEATURE_ID, featureRunTag, foldFeature } from "../../core/feature";

export { FEATURE_CLAIM_BUILTIN } from "../../core/feature";

export function isFeatureClaimBuiltin(run: string): boolean {
  return run.trim().split(/\s+/)[0] === FEATURE_CLAIM_BUILTIN;
}

export interface FeatureClaimBuiltinOpts {
  /** `$HOWDAH_HOME/features` — where a feature's log lives */
  featuresDir?: string;
}

const unclaimed = (reason: string): AttemptResult => ({ status: "failed", writes: {}, reason, code: "feature-unclaimed" });

export function featureClaimBuiltinExecutor(opts: FeatureClaimBuiltinOpts = {}): Executor {
  return async (args): Promise<AttemptResult> => {
    const { def, nodeId, visit, runId, log, reads } = args;
    if (def.kind !== "command") throw new Error(`${FEATURE_CLAIM_BUILTIN} on a non-command node`);
    const producible = FEATURE_CLAIM_PRODUCES as readonly string[];
    const unproducible = Object.keys(def.writes ?? {}).filter((k) => !producible.includes(k));
    if (unproducible.length) return { status: "failed", writes: {}, reason: `${FEATURE_CLAIM_BUILTIN} cannot produce ${unproducible.join(", ")} — it publishes nothing` };
    const unread = FEATURE_CLAIM_READS.filter((k) => !((def.reads ?? []) as string[]).includes(k));
    if (unread.length) return { status: "failed", writes: {}, reason: `${FEATURE_CLAIM_BUILTIN} works from ${unread.join(", ")}, which this step does not read` };

    const raw = reads.feature;
    // the optional input's default: a plan with no feature runs as it always did
    if (raw === undefined || raw === null || raw === "") return { status: "succeeded", writes: {} };

    const tag = featureRunTag({ inputs: { feature: raw } });
    if (!tag)
      return unclaimed(
        `This plan was given a feature input that names no feature (${JSON.stringify(raw).slice(0, 120)}). ` +
          `Start a feature's plan with \`bun cli/main.ts feature launch <feature-id>\`, then \`abort ${runId}\`.`,
      );
    const remedy = `Start it with \`bun cli/main.ts feature launch ${tag.feature}\` (or Approve on the feature's page), which claims the plan first, then \`abort ${runId}\`.`;
    if (!opts.featuresDir || !FEATURE_ID.test(tag.feature))
      return unclaimed(`This plan names feature ${tag.feature}, but its log cannot be read here. ${remedy}`);
    const events = readLog<FeatureEvent>(join(opts.featuresDir, tag.feature, "feature.jsonl"));
    if (events.length === 0) return unclaimed(`This plan names feature ${tag.feature}, which does not exist. ${remedy}`);
    const launch = foldFeature(events).launch;
    if (!launch)
      return unclaimed(`This plan was started for feature ${tag.feature}, but the feature never claimed a plan launch — it was started by hand. ${remedy}`);
    if (launch.run_id !== runId)
      return unclaimed(
        `Feature ${tag.feature}'s plan is ${launch.run_id} (revision ${launch.revision}), not this run (${runId}): a feature has one plan. ` +
          `Open that run, or ${remedy.charAt(0).toLowerCase()}${remedy.slice(1)}`,
      );
    log.append({ type: "chunk", node: nodeId, visit, turn: 1, index: 0, kind: "text", content: `launched from feature ${tag.feature} (revision ${launch.revision})` });
    return { status: "succeeded", writes: {} };
  };
}
