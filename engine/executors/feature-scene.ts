/**
 * `feature:scene` — HOW-126 (docs/designs/feature-copilot.md CP-2, CP-6; eng review D5):
 * question-feature's first step, run before EVERY co-pilot turn. It reads the feature's latest
 * saved scene and publishes two context values, so each turn's `context_read` holds exactly what
 * it was shown and `reconstructRender` re-hashes it like any other value:
 *
 *   feature.scene    { scene_hash, text, gaps, unapproved, picture, element_ids, slugs }
 *                      gaps       core/feature.ts pictureGaps — B1a's checks, the SAME function
 *                      unapproved core/feature.ts unapprovedChanges
 *                      text       core/copilot.ts sceneText
 *                      picture    `features/<id>/previews/<scene_hash>.png` copied into the run
 *                                 directory (the agent's working directory: the run has no
 *                                 workspace), or null when the viewer never uploaded one for THIS
 *                                 hash — so the picture and the text cannot describe different
 *                                 scenes. A stale PNG is never copied.
 *   copilot.history  core/copilot.ts foldCopilotHistory over every `copilot--<id>--g<n>` log in
 *                    the runs directory, oldest first — this generation's included, so the answer
 *                    that resumed the run is already in it (D5: feature:scene runs after the
 *                    reply is logged).
 *   copilot.answer   HOW-130: core/copilot.ts answerForTurn over that SAME fold — the answer this
 *                    turn is rendered with, or null. A level's quote is checked against its typed
 *                    part (core/copilot-levels.ts); `slugs` above is what a level may rate.
 *
 * A feature that cannot be read fails the step — no feature, an unreadable log or scene — so the
 * run parks and RINGS (CP-5: only `awaiting-answer` is quiet). A feature with nothing saved yet
 * publishes a text that says so.
 *
 * The scene file is read here (gunzip + JSON), not through web/feature.ts: the engine does not
 * import web/. The layout it reads is web/feature.ts's `featurePaths`.
 */
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { AttemptResult, Executor } from "../run";
import { readLog } from "../../log/write";
import type { FeatureEvent } from "../../log/feature-events";
import { FEATURE_ID, featureRunTag, foldFeature, pictureGaps, resolvePicture, unapprovedChanges, type Scene } from "../../core/feature";
import {
  answerForTurn, COPILOT_ANSWER_KEY, COPILOT_HISTORY_KEY, FEATURE_SCENE_BUILTIN, FEATURE_SCENE_KEY, FEATURE_SCENE_PRODUCES, FEATURE_SCENE_READS,
  foldCopilotHistory, parseCopilotRunId, sceneText, type CopilotGeneration, type FeatureScene,
} from "../../core/copilot";

export { FEATURE_SCENE_BUILTIN } from "../../core/copilot";

export function isFeatureSceneBuiltin(run: string): boolean {
  return run.trim().split(/\s+/)[0] === FEATURE_SCENE_BUILTIN;
}

export interface FeatureSceneBuiltinOpts {
  /** `$HOWDAH_HOME/features` — where a feature's log, scenes and previews live */
  featuresDir?: string;
}

const SHA = /^[0-9a-f]{64}$/;

/** a saved scene by hash, or why it cannot be read */
export function readSceneFile(featuresDir: string, id: string, hash: string): { ok: true; scene: Scene } | { ok: false; reason: string } {
  if (!SHA.test(hash)) return { ok: false, reason: `"${hash}" is not a scene hash` };
  const path = join(featuresDir, id, "scenes", `${hash}.json.gz`);
  if (!existsSync(path)) return { ok: false, reason: `scene ${hash.slice(0, 12)} is missing from disk` };
  try {
    const parsed = JSON.parse(new TextDecoder().decode(gunzipSync(readFileSync(path)))) as { elements?: unknown };
    if (!Array.isArray(parsed.elements)) return { ok: false, reason: `scene ${hash.slice(0, 12)} is not a drawing` };
    return { ok: true, scene: { elements: parsed.elements as Scene["elements"] } };
  } catch (err) {
    return { ok: false, reason: `scene ${hash.slice(0, 12)} cannot be read: ${(err as Error).message}` };
  }
}

/** every co-pilot generation of this feature in the runs directory, oldest first (D7) */
export function copilotGenerations(runsDir: string, featureId: string): CopilotGeneration[] {
  if (!existsSync(runsDir)) return [];
  const out: CopilotGeneration[] = [];
  for (const name of readdirSync(runsDir)) {
    const p = parseCopilotRunId(name);
    if (!p || p.feature !== featureId) continue;
    const path = join(runsDir, name, "run.jsonl");
    if (!existsSync(path)) continue;
    out.push({ generation: p.generation, events: readLog(path) });
  }
  return out.sort((a, b) => a.generation - b.generation);
}

const failed = (reason: string): AttemptResult => ({ status: "failed", writes: {}, reason });

export function featureSceneBuiltinExecutor(opts: FeatureSceneBuiltinOpts = {}): Executor {
  return async (args): Promise<AttemptResult> => {
    const { def, nodeId, visit, log, reads } = args;
    if (def.kind !== "command") throw new Error(`${FEATURE_SCENE_BUILTIN} on a non-command node`);
    const producible = FEATURE_SCENE_PRODUCES as readonly string[];
    const unproducible = Object.keys(def.writes ?? {}).filter((k) => !producible.includes(k));
    if (unproducible.length) return failed(`${FEATURE_SCENE_BUILTIN} cannot produce ${unproducible.join(", ")} — it publishes ${producible.join(", ")}`);
    const unread = FEATURE_SCENE_READS.filter((k) => !((def.reads ?? []) as string[]).includes(k));
    if (unread.length) return failed(`${FEATURE_SCENE_BUILTIN} works from ${unread.join(", ")}, which this step does not read`);

    const tag = featureRunTag({ inputs: { feature: reads.feature } });
    if (!tag) return failed(`This co-pilot run names no feature (its feature input is ${JSON.stringify(reads.feature ?? null).slice(0, 120)}). Start it from the feature's page: Question my drawing.`);
    const id = tag.feature;
    if (!opts.featuresDir || !FEATURE_ID.test(id)) return failed(`Feature ${id}'s drawing cannot be read here: this installation did not say where features live.`);
    const events = readLog<FeatureEvent>(join(opts.featuresDir, id, "feature.jsonl"));
    if (events.length === 0) return failed(`Feature ${id} does not exist, so there is no drawing to question.`);
    const state = foldFeature(events);

    let scene: Scene | null = null;
    if (state.latestScene) {
      const r = readSceneFile(opts.featuresDir, id, state.latestScene);
      if (!r.ok) return failed(`Feature ${id}'s latest drawing cannot be read: ${r.reason}. Open the feature's page to restore the previous drawing, then retry this step.`);
      scene = r.scene;
    }
    const picture = resolvePicture(state, scene);
    const gaps = pictureGaps(state, scene, picture);
    const unapproved = unapprovedChanges(state, picture);

    // the PNG of exactly this scene, or none: never a stale one
    const runDir = dirname(log.path);
    let png: string | null = null;
    if (state.latestScene) {
      const src = join(opts.featuresDir, id, "previews", `${state.latestScene}.png`);
      if (existsSync(src)) {
        png = `scene-${state.latestScene.slice(0, 12)}.png`;
        copyFileSync(src, join(runDir, png));
      }
    }

    const value: FeatureScene = {
      scene_hash: state.latestScene,
      text: sceneText(state, scene, picture, gaps, unapproved),
      gaps,
      unapproved,
      picture: png,
      element_ids: (scene?.elements ?? []).filter((e) => e.isDeleted !== true).map((e) => e.id),
      slugs: state.boxes.map((b) => b.slug),
    };
    const history = foldCopilotHistory(copilotGenerations(dirname(runDir), id));
    log.append({
      type: "chunk", node: nodeId, visit, turn: 1, index: 0, kind: "text",
      content: `read feature ${id}'s drawing${state.latestScene ? ` (scene ${state.latestScene.slice(0, 12)})` : " (nothing saved yet)"}: ${gaps.length} gap${gaps.length === 1 ? "" : "s"}, ${png ? "with its picture" : "text only (no picture of this scene)"}; ${history.exchanges.length} earlier exchange${history.exchanges.length === 1 ? "" : "s"}`,
    });
    const writes: Record<string, unknown> = { [FEATURE_SCENE_KEY]: value, [COPILOT_HISTORY_KEY]: history };
    // a step declared before HOW-130 (a pinned old graph) does not take copilot.answer; publish it only where declared
    if (COPILOT_ANSWER_KEY in (def.writes ?? {})) writes[COPILOT_ANSWER_KEY] = answerForTurn(history);
    return { status: "succeeded", writes };
  };
}
