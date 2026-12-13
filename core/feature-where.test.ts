/**
 * HOW-116 (S3 "What this means for the build" → PR 2; FC-6 2c): the Where lens's lanes, untagged
 * share, touch, summary sentence, drift count, files and map tiers.
 *
 * Split from core/feature.test.ts on purpose: that file is the HOW-85 reproduction file, run at
 * the merge-base, where these exports do not exist — importing them there made the whole file
 * fail to load, which is not a reproduction. Tests of exports added on or after HOW-116 go here.
 */

import { describe, expect, test } from "bun:test";
import {
  driftCount, emptyWhere, filesOf, TIER_WORDS, untaggedLine, weakestTier, whereFold, whereSummary,
  type Revision, type WhereChild, type WhereComponent,
} from "./feature";

const rev = (boxes: string[], links: Array<[string, string, string]> = []): Pick<Revision, "boxes" | "links"> => ({
  boxes: boxes.map((slug) => ({ slug, name: slug, element_id: `e-${slug}` })),
  links: links.map(([element_id, from, to]) => ({ element_id, from, to })),
});

describe("emptyWhere", () => {
  test("is the full empty WhereResult (core/feature.test.ts's 'no revision judges nothing' spells the same literal)", () => {
    expect(emptyWhere()).toEqual({ boxes: {}, links: [], builtNotDrawn: [], unprovenLinks: [], removedAfterBuild: [], outsidePicture: [], unassigned: [], untagged: [], unmapped: [], stillBuilding: 0 });
  });
});

// S3 ("What this means for the build" → PR 2): the lanes, the untagged share, touch

const comp = (id: string, feature_box: string | undefined, extra: Partial<WhereComponent> = {}): WhereComponent => ({ id, ...(feature_box !== undefined ? { feature_box } : {}), ...extra });
const mapped = (run: string, boxes: string[], state: WhereChild["state"], components: WhereComponent[], links: Array<[string, string]> = []): WhereChild => ({
  run, boxes, state, map: { components, links: links.map(([from, to]) => ({ from, to })) },
});

describe("whereFold: S3's lanes, untagged share and touch", () => {
  test("the lane comes from none_kind, never from the name: a *.test.ts tagged internal stays internal", () => {
    const w = whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [
      comp("api.test.ts", "none", { none_kind: "internal", label: "api.test.ts" }),
      comp("helpers", "none", { none_kind: "check" }),
    ])]);
    expect(w.outsidePicture).toEqual([{ run: "r1", component: "api.test.ts", lane: "internal" }, { run: "r1", component: "helpers", lane: "check" }]);
  });
  test("a none component with no (or an unknown) none_kind has lane null — listed, not guessed", () => {
    const w = whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", "none"), comp("b", "none", { none_kind: "tests" })])]);
    expect(w.outsidePicture.map((c) => c.lane)).toEqual([null, null]);
  });
  test("unassigned stays apart from outside the picture, and never takes a lane", () => {
    const w = whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", undefined, { none_kind: "check" }), comp("b", "nope"), comp("c", "none", { none_kind: "check" })])]);
    expect(w.unassigned).toEqual([{ run: "r1", component: "a" }, { run: "r1", component: "b" }]);
    expect(w.outsidePicture).toEqual([{ run: "r1", component: "c", lane: "check" }]);
  });
  test("the untagged share counts building components only, none and unassigned together, per change", () => {
    const w = whereFold([rev(["api"])], [
      mapped("r1", ["api"], "succeeded", [comp("a", "api"), comp("b", "none"), comp("c", undefined), comp("d", "api", { status: "reused" }), comp("e", "none", { status: "external" })]),
      mapped("r2", ["api"], "succeeded", [comp("x", "api")]),
    ]);
    expect(w.untagged).toEqual([{ run: "r1", building: 3, none: 1, unassigned: 1 }, { run: "r2", building: 1, none: 0, unassigned: 0 }]);
    expect(untaggedLine(w.untagged[0]!)).toBe("2 of 3 parts of this change have no box (67%)");
    expect(untaggedLine(w.untagged[1]!)).toBe("Every part of this change has a box (1 of 1)");
    expect(untaggedLine({ run: "r", building: 9, none: 4, unassigned: 0 })).toBe("4 of 9 parts of this change have no box (44%)");
  });
  test("a claim on a removed box is tagged, so it is not in the untagged share", () => {
    const w = whereFold([rev(["api", "queue"]), rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", "queue")])]);
    expect(w.untagged).toEqual([{ run: "r1", building: 1, none: 0, unassigned: 0 }]);
  });
  test("S3 point 3: an unclaimed box is 'reached as a neighbour' when a reused component names it, else 'not touched'", () => {
    const w = whereFold([rev(["api", "email", "legacy"])], [mapped("r1", ["api"], "succeeded", [comp("a", "api"), comp("e", "email", { status: "reused" })])]);
    expect(w.boxes.api!.touch).toBe("claimed");
    expect(w.boxes.email!.touch).toBe("neighbour");
    expect(w.boxes.legacy!.touch).toBe("untouched");
  });
  test("a mark from a still-running child is provisional; runs still building are counted", () => {
    const w = whereFold([rev(["api", "web"])], [mapped("r1", ["api"], "running", [comp("a", "api")]), mapped("r2", ["web"], "succeeded", [comp("w", "web")])]);
    expect(w.boxes.api!.provisional).toBe(true);
    expect(w.boxes.web!.provisional).toBe(false);
    expect(w.stillBuilding).toBe(1);
  });
  test("a finished child with no change_map is unmapped (FCD-3's 'Map this change'); a running one is not", () => {
    const w = whereFold([rev(["api"])], [{ run: "r1", boxes: ["api"], state: "succeeded", map: null }, { run: "r2", boxes: ["api"], state: "running", map: null }]);
    expect(w.unmapped).toEqual([{ run: "r1", state: "succeeded" }]);
    expect(w.untagged).toEqual([]);
  });
});

describe("whereSummary and driftCount", () => {
  test("the FCD-1 sentence says only what is true", () => {
    const w = whereFold([rev(["api", "queue", "web"], [["a-1", "api", "queue"]])], [mapped("r1", ["api", "queue", "web"], "succeeded", [comp("a", "api"), comp("q", "queue"), comp("x", undefined), comp("y", "zzz")])]);
    expect(whereSummary(w)).toBe("2 of 3 boxes built · 1 drawn link missing · 2 unassigned");
    // drawn-not-built 1 + web not built 1 + unassigned 2
    expect(driftCount(w)).toBe(4);
  });
  test("nothing to report is the boxes alone; no revision is empty", () => {
    expect(whereSummary(whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", "api")])]))).toBe("1 of 1 box built");
    expect(whereSummary(emptyWhere())).toBe("");
    expect(driftCount(emptyWhere())).toBe(0);
  });
});

describe("filesOf (2c: structural, never fuzzy)", () => {
  test("backticked repo-relative paths with an extension; line suffixes dropped; absolute, .. and calls refused", () => {
    expect(filesOf({ how: [
      "`web/feature.ts`: adds `whereChildren` and `featureView()`",
      "Edits `core/feature.ts:640-700` and `./map/types.ts`.",
      "Not `/etc/passwd`, not `../secret.ts`, not `https://x.io/a.js`, not `foo.bar()`",
      "Styles in `howdah.css`; config `bunfig.toml`; `e.g` and `README` are not files",
    ] })).toEqual(["web/feature.ts", "core/feature.ts", "map/types.ts", "howdah.css", "bunfig.toml"]);
    expect(filesOf({})).toEqual([]);
  });
});

describe("weakestTier (2c: never upgraded)", () => {
  test("the weakest in SM-D4 order; an unknown tier counts as the weakest; none is null", () => {
    expect(weakestTier(["syntactic", "resolved"])).toBe("syntactic");
    expect(weakestTier(["syntactic", "unresolved"])).toBe("unresolved");
    expect(weakestTier(["observed", "made-up"])).toBe("unresolved");
    expect(weakestTier([])).toBeNull();
    expect(TIER_WORDS.syntactic).toBe("syntactic: parsed, not run");
  });
});
