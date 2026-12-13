/**
 * HOW-111: seed ONE finished fixture run into a temp HOWDAH_HOME, produced by the REAL engine
 * (quick-task, with an in-process agent executor standing in for the model), so the viewer under
 * test shows a genuine run with a name, a status and a Build transcript. Nothing outside `home`
 * is written.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Engine, type Executor } from "../../engine/run";
import { quickTask } from "../../graphs/quick-task";

export const FIXTURE_RUN_ID = "qa-spike-fixture";
export const FIXTURE_RUN_NAME = "Rename the settings toggle";

export async function seedFixtureRun(home: string): Promise<{ runId: string; name: string }> {
  const dir = join(home, "runs", FIXTURE_RUN_ID);
  mkdirSync(dir, { recursive: true });
  const agent: Executor = async ({ log, nodeId, visit }) => {
    log.append({ type: "chunk", node: nodeId, visit, turn: 1, index: 0, kind: "text", content: "Renamed the toggle and updated its test." });
    log.append({ type: "turn-finalized", node: nodeId, visit, turn: 1 }); // the turn ended — else the viewer says the process died in it
    return { status: "succeeded", writes: { summary: "Renamed the settings toggle." } };
  };
  const engine = new Engine(quickTask, { dir, executors: { agent }, name: FIXTURE_RUN_NAME });
  const state = await engine.start({ goal: "Rename the settings toggle to 'Sound'" });
  if (state.state !== "finished") throw new Error(`fixture run did not finish: ${JSON.stringify(state)}`);
  return { runId: FIXTURE_RUN_ID, name: FIXTURE_RUN_NAME };
}
