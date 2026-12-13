/**
 * HOW-115 (R18): `feature:check-claim` — plan-feature's first step. Empty `feature` routes on;
 * otherwise only a `plan-launch-claimed` naming THIS run lets the plan go on.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../../log/write";
import type { FeatureEvent } from "../../log/feature-events";
import { featureInput } from "../../core/feature";
import { featureClaimBuiltinExecutor } from "./feature-claim";

const FID = "billing-abc123";

function setup(extra: FeatureEvent[] = [], withFeature = true) {
  const featuresDir = mkdtempSync(join(tmpdir(), "howdah-claim-features-"));
  if (withFeature) {
    const flog = new EventLog<FeatureEvent>(join(featuresDir, FID, "feature.jsonl"));
    flog.append({ type: "feature-created", name: "Billing", workspaces: ["api"], goal: "g" });
    for (const e of extra) flog.append(e);
  }
  const runDir = mkdtempSync(join(tmpdir(), "howdah-claim-run-"));
  const log = new EventLog(join(runDir, "run.jsonl"));
  const run = (feature: unknown, def: Record<string, unknown> = {}, runId = "feature--billing-abc123--r1") =>
    featureClaimBuiltinExecutor({ featuresDir })({
      nodeId: "feature.check_claim", visit: 1, attemptId: "x", cwd: undefined, runId, log, effects: {} as any,
      def: { kind: "command", run: "feature:check-claim", reads: ["feature"], writes: {}, ...def } as any,
      reads: { feature },
    });
  return { run, log };
}

const claimed: FeatureEvent = { type: "plan-launch-claimed", revision: 1, run_id: "feature--billing-abc123--r1" };

describe("feature:check-claim", () => {
  test("an empty feature (the default) succeeds and publishes nothing", async () => {
    const { run } = setup();
    expect(await run("")).toEqual({ status: "succeeded", writes: {} });
    expect(await run(undefined)).toEqual({ status: "succeeded", writes: {} });
  });

  test("a feature with no claim parks feature-unclaimed, naming `feature launch <id>`", async () => {
    const { run } = setup();
    const r = await run(JSON.stringify({ id: FID, boxes: [] }));
    expect(r).toMatchObject({ status: "failed", code: "feature-unclaimed" });
    expect(r.reason).toContain(`bun cli/main.ts feature launch ${FID}`);
    expect(r.reason).toContain("abort feature--billing-abc123--r1");
  });

  test("a claim naming this run succeeds and says so in the thread; one naming another run parks", async () => {
    const { run, log } = setup([claimed]);
    expect(await run(featureInput(FID, ["api"]))).toEqual({ status: "succeeded", writes: {} });
    expect(log.read().at(-1)).toMatchObject({ type: "chunk", content: `launched from feature ${FID} (revision 1)` });
    const other = await run(featureInput(FID, ["api"]), {}, "plan-feature-by-hand");
    expect(other).toMatchObject({ status: "failed", code: "feature-unclaimed" });
    expect(other.reason).toContain("feature--billing-abc123--r1");
  });

  test("a bare feature id is read the same way featureRunTag reads one", async () => {
    const { run } = setup([claimed]);
    expect((await run(FID)).status).toBe("succeeded");
  });

  test("no such feature, or a value that names none, parks", async () => {
    const { run } = setup([], false);
    expect(await run(featureInput(FID, []))).toMatchObject({ status: "failed", code: "feature-unclaimed" });
    expect((await run("{not json")).reason).toContain("names no feature");
  });

  test("a step declaring writes, or not reading `feature`, is refused as a graph bug", async () => {
    const { run } = setup([claimed]);
    expect((await run("", { writes: { x: { scope: "sticky" } } })).reason).toContain("publishes nothing");
    expect((await run("", { reads: [] })).reason).toContain("does not read");
  });
});
