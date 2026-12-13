/**
 * The slice-plan validator (HOW-23). Every refusal here is read by the PROPOSER, not by a
 * human, so the tests assert the words that tell it what to do next — not only that it failed.
 */
import { describe, expect, test } from "bun:test";
import { dependencyCycles, describeDep, MAX_SLICES, planFeatureOf, stackBase, uncoveredBoxes, validateSlicePlan, type Slice } from "./slice-plan";

const OPTS: { knownWorkspaces: string[]; parentWorkspace?: string | null } = { knownWorkspaces: ["api", "web"] };

/** `over` is deliberately untyped: most of these tests feed the validator what a MODEL sent. */
const slice = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "add-endpoint",
  title: "Add the endpoint",
  goal: "a caller can POST /things",
  work: "scope: the route and its handler. acceptance: 201 with the created thing.",
  verify: "curl the endpoint and see a 201",
  depends_on: [],
  ...over,
});

const plan = (slices: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) => ({
  feature: "things end to end",
  slices,
  out_of_scope: ["the admin UI"],
  risks: ["the migration is not reversible"],
  ...over,
});

const errorsOf = (v: unknown, opts = OPTS): string[] => {
  const r = validateSlicePlan(v, opts);
  if (r.ok) throw new Error(`expected a refusal, got ok: ${JSON.stringify(r.plan)}`);
  return r.errors;
};

const joined = (v: unknown, opts = OPTS) => errorsOf(v, opts).join("\n");

describe("a plan that is accepted", () => {
  test("normalises a well-formed plan and keeps declaration order", () => {
    const r = validateSlicePlan(
      plan([slice({ id: "b", depends_on: ["a"] }), slice({ id: "a", workspace: "web" })]),
      OPTS,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.slices.map((s) => s.id)).toEqual(["b", "a"]);
    expect(r.plan.slices[1]!.workspace).toBe("web");
    expect(r.plan.feature).toBe("things end to end");
    expect(r.plan.out_of_scope).toEqual(["the admin UI"]);
    expect(r.plan.risks).toEqual(["the migration is not reversible"]);
  });

  test("an omitted workspace stays omitted — the child inherits the parent's", () => {
    const r = validateSlicePlan(plan([slice()]), OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.slices[0]!.workspace).toBeUndefined();
    expect(r.plan.slices[0]!.depends_on).toEqual([]);
  });

  test("omitted depends_on, out_of_scope and risks read as empty, not as errors", () => {
    const one = slice();
    delete one.depends_on;
    const r = validateSlicePlan({ feature: "f", slices: [one] }, OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.slices[0]!.depends_on).toEqual([]);
    expect(r.plan.out_of_scope).toEqual([]);
    expect(r.plan.risks).toEqual([]);
  });

  test("text fields are trimmed", () => {
    const r = validateSlicePlan(plan([slice({ title: "  Add the endpoint  " })]), OPTS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.slices[0]!.title).toBe("Add the endpoint");
  });

  test("a forward dependency is fine — order in the array is not the dependency order", () => {
    expect(validateSlicePlan(plan([slice({ id: "a", depends_on: ["b"] }), slice({ id: "b" })]), OPTS).ok).toBe(true);
  });

  test("exactly MAX_SLICES is allowed", () => {
    const slices = Array.from({ length: MAX_SLICES }, (_, i) => slice({ id: `s-${i}` }));
    expect(validateSlicePlan(plan(slices), OPTS).ok).toBe(true);
  });
});

describe("the shape of the plan itself", () => {
  test("a non-object is refused naming what it got", () => {
    expect(joined("a plan")).toContain("must be a JSON object");
    expect(joined(null)).toContain("must be a JSON object");
    expect(joined([slice()])).toContain("must be a JSON object");
  });

  test("slices missing or not an array", () => {
    expect(joined({ feature: "f" })).toContain('"slices" must be an array');
    expect(joined({ feature: "f", slices: "one and two" })).toContain('"slices" must be an array');
  });

  test("an empty plan is refused — a decomposition has to propose something", () => {
    expect(joined(plan([]))).toContain("at least one vertical slice");
  });

  test("more than MAX_SLICES asks for a smaller first tranche rather than just saying no", () => {
    const slices = Array.from({ length: MAX_SLICES + 1 }, (_, i) => slice({ id: `s-${i}` }));
    const message = joined(plan(slices));
    expect(message).toContain(`${MAX_SLICES + 1} slices`);
    expect(message).toContain("smaller first tranche");
  });

  test("a non-object slice is refused by position, since it has no id to name", () => {
    expect(joined(plan(["build the thing" as unknown as Record<string, unknown>]))).toContain("slice 1 is a string");
  });
});

describe("slice ids (they become the child run id and its branch)", () => {
  test.each([
    ["Add Endpoint", "upper case"],
    ["add endpoint", "a space"],
    ["-leading", "a leading hyphen"],
    ["add/endpoint", "a path separator"],
    ["", "empty"],
    ["a".repeat(42), "too long"],
  ])("%s (%s) is refused, explaining that the id is identity", (id) => {
    const message = joined(plan([slice({ id })]));
    expect(message).toContain("child run id");
    expect(message).toContain("lower-case letters, digits and hyphens");
  });

  test("a missing id is refused, not read as blank", () => {
    const s = slice();
    delete s.id;
    expect(joined(plan([s]))).toContain("is not a slug");
  });

  test("41 characters is the limit, 42 is not", () => {
    expect(validateSlicePlan(plan([slice({ id: "a".repeat(41) })]), OPTS).ok).toBe(true);
    expect(errorsOf(plan([slice({ id: "a".repeat(42) })])).length).toBe(1);
  });

  test("duplicate ids are refused, and the duplicate is not also reported as a dependency target", () => {
    const message = joined(plan([slice({ id: "same" }), slice({ id: "same" })]));
    expect(message).toContain('duplicate id "same"');
  });
});

describe("required prose", () => {
  test.each(["title", "goal", "work", "verify"])("a blank %s is refused, naming the slice and what the field is for", (field) => {
    const message = joined(plan([slice({ [field]: "   " })]));
    expect(message).toContain(`slice "add-endpoint": "${field}" is blank`);
  });

  test("a missing field reads as missing rather than blank", () => {
    const s = slice();
    delete s.work;
    expect(joined(plan([s]))).toContain('"work" is missing');
  });

  test("a non-string field is refused", () => {
    expect(joined(plan([slice({ title: 42 })]))).toContain('"title" is a number');
  });
});

describe("workspaces (a slice that could never be launched is refused before approval)", () => {
  test("an unregistered workspace lists what IS registered", () => {
    const message = joined(plan([slice({ workspace: "mobile" })]));
    expect(message).toContain('workspace "mobile" is not registered');
    expect(message).toContain("api, web");
  });

  test("with nothing registered, the refusal says so and names the verb", () => {
    const message = joined(plan([slice({ workspace: "mobile" })]), { knownWorkspaces: [] });
    expect(message).toContain("no repo workspaces are registered");
    expect(message).toContain("howdah workspace add");
  });

  test("a blank or non-string workspace is refused rather than treated as omitted", () => {
    expect(joined(plan([slice({ workspace: "  " })]))).toContain('"workspace" is blank');
    expect(joined(plan([slice({ workspace: 7 })]))).toContain('"workspace" is a number');
  });

  test("an explicit null workspace reads as omitted", () => {
    expect(validateSlicePlan(plan([slice({ workspace: null })]), OPTS).ok).toBe(true);
  });
});

describe("depends_on", () => {
  test("an unknown id lists the ids the plan does have", () => {
    const message = joined(plan([slice({ id: "a", depends_on: ["nope"] }), slice({ id: "b" })]));
    expect(message).toContain('depends_on "nope"');
    expect(message).toContain("have: a, b");
  });

  test("a self-dependency is refused on its own terms", () => {
    expect(joined(plan([slice({ id: "a", depends_on: ["a"] })]))).toContain("depends_on names itself");
  });

  test("a non-array depends_on is refused", () => {
    expect(joined(plan([slice({ depends_on: "the other one" })]))).toContain('"depends_on" is a string');
  });

  test("a cycle is found over the object form too", () => {
    const message = joined(
      plan([slice({ id: "a", depends_on: [{ slice: "b", until: "published" }] }), slice({ id: "b", depends_on: [{ slice: "a", until: "package" }] })]),
    );
    expect(message).toContain("cycle (a → b → a)");
  });
});

describe("depends_on until (HOW-57)", () => {
  const accepted = (v: unknown, opts: Parameters<typeof validateSlicePlan>[1] = OPTS) => {
    const r = validateSlicePlan(v, opts);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return r.plan;
  };

  test("the string form still parses, and means merged", () => {
    const p = accepted(plan([slice({ id: "a", depends_on: ["b"] }), slice({ id: "b" })]));
    expect(p.slices[0]!.depends_on).toEqual([{ slice: "b", until: "merged" }]);
  });

  test("the object form parses each until", () => {
    const p = accepted(
      plan([
        slice({ id: "a", depends_on: [{ slice: "b", until: "published" }, { slice: "c", until: "package" }, { slice: "d", until: "merged" }] }),
        slice({ id: "b" }), slice({ id: "c", workspace: "api" }), slice({ id: "d" }),
      ]),
    );
    expect(p.slices[0]!.depends_on).toEqual([
      { slice: "b", until: "published" },
      { slice: "c", until: "package" },
      { slice: "d", until: "merged" },
    ]);
    expect(stackBase(p.slices[0]!)).toEqual({ slice: "b", until: "published" });
    expect(stackBase(p.slices[1]!)).toBeUndefined();
  });

  test("an object with no until means merged, like the string form", () => {
    const p = accepted(plan([slice({ id: "a", depends_on: [{ slice: "b" }] }), slice({ id: "b" })]));
    expect(p.slices[0]!.depends_on).toEqual([{ slice: "b", until: "merged" }]);
  });

  test("an unknown until is refused, naming the three it may be", () => {
    expect(joined(plan([slice({ id: "a", depends_on: [{ slice: "b", until: "deployed" }] }), slice({ id: "b" })]))).toBe(
      'slice "a": depends_on[0]: "until" is "deployed" — it must be "published" (stack on its open PR, same repo), ' +
        '"merged" (wait for its PR to merge) or "package" (merged, and its package published)',
    );
  });

  test("an entry that is neither a string nor { slice } is refused", () => {
    expect(joined(plan([slice({ id: "a", depends_on: [42] })]))).toBe(
      'slice "a": depends_on[0] is a number — each dependency is { "slice": <id of a slice in this plan>, "until": "published" | "merged" | "package" }',
    );
  });

  test("the same dependency twice is refused", () => {
    expect(joined(plan([slice({ id: "a", depends_on: ["b", { slice: "b", until: "package" }] }), slice({ id: "b" })]))).toBe(
      'slice "a": depends_on[1]: "b" is listed twice — name each dependency once, with the furthest "until" it needs',
    );
  });

  test("one published dependency in the same workspace is the stack base", () => {
    expect(validateSlicePlan(plan([slice({ id: "fe-2", workspace: "web", depends_on: [{ slice: "fe-1", until: "published" }] }), slice({ id: "fe-1", workspace: "web" })]), OPTS).ok).toBe(true);
    // both omitted: both are the run's own workspace, known or not
    expect(validateSlicePlan(plan([slice({ id: "a", depends_on: [{ slice: "b", until: "published" }] }), slice({ id: "b" })]), OPTS).ok).toBe(true);
  });

  test("two published dependencies are refused", () => {
    expect(
      joined(
        plan([
          slice({ id: "a", depends_on: [{ slice: "b", until: "published" }, { slice: "c", until: "published" }] }),
          slice({ id: "b" }), slice({ id: "c" }),
        ]),
      ),
    ).toBe(
      'slice "a": "b" and "c" are both "until": "published" — at most one published dependency, which is the stack base ' +
        "this slice's branch is built on; make the others \"merged\" or \"package\"",
    );
  });

  test("a published dependency in another workspace is refused", () => {
    expect(joined(plan([slice({ id: "fe-1", workspace: "web", depends_on: [{ slice: "be-1", until: "published" }] }), slice({ id: "be-1", workspace: "api" })]))).toBe(
      'slice "fe-1" (web) stacks on "be-1" (api) with "until": "published" — a stack base must be in the same workspace; ' +
        'use "merged" or "package" across repos',
    );
  });

  test("an omitted workspace is compared as the run's own when that is known", () => {
    const plain = plan([slice({ id: "fe-1", workspace: "web", depends_on: [{ slice: "be-1", until: "published" }] }), slice({ id: "be-1" })]);
    expect(validateSlicePlan(plain, { ...OPTS, parentWorkspace: "web" }).ok).toBe(true);
    expect(joined(plain, { ...OPTS, parentWorkspace: "api" })).toContain("a stack base must be in the same workspace");
    // unknown: an omitted workspace cannot be proven equal to a named one, so it is refused
    expect(joined(plain)).toContain(`"be-1" (this run's own workspace)`);
  });

  test("package across repos is fine — it is how the FE waits for the BE's client", () => {
    expect(validateSlicePlan(plan([slice({ id: "fe-1", workspace: "web", depends_on: [{ slice: "be-1", until: "package" }] }), slice({ id: "be-1", workspace: "api" })]), OPTS).ok).toBe(true);
  });

  test("describeDep reads as prose", () => {
    expect(describeDep({ slice: "be-1", until: "package" })).toBe("be-1 (until package)");
  });

  test("a two-slice cycle is named as a loop", () => {
    const message = joined(plan([slice({ id: "a", depends_on: ["b"] }), slice({ id: "b", depends_on: ["a"] })]));
    expect(message).toContain("cycle (a → b → a)");
    expect(message).toContain("could ever ship first");
  });

  test("a longer cycle is named in full and reported once", () => {
    const errors = errorsOf(
      plan([
        slice({ id: "a", depends_on: ["b"] }),
        slice({ id: "b", depends_on: ["c"] }),
        slice({ id: "c", depends_on: ["a"] }),
      ]),
    );
    expect(errors.filter((e) => e.includes("cycle")).length).toBe(1);
    expect(errors[0]).toContain("a → b → c → a");
  });

  test("two independent cycles are both reported", () => {
    const errors = errorsOf(
      plan([
        slice({ id: "a", depends_on: ["b"] }),
        slice({ id: "b", depends_on: ["a"] }),
        slice({ id: "c", depends_on: ["d"] }),
        slice({ id: "d", depends_on: ["c"] }),
      ]),
    );
    expect(errors.filter((e) => e.includes("cycle")).length).toBe(2);
  });

  test("a diamond is not a cycle", () => {
    expect(
      validateSlicePlan(
        plan([
          slice({ id: "base" }),
          slice({ id: "left", depends_on: ["base"] }),
          slice({ id: "right", depends_on: ["base"] }),
          slice({ id: "top", depends_on: ["left", "right"] }),
        ]),
        OPTS,
      ).ok,
    ).toBe(true);
  });
});

describe("dependencyCycles", () => {
  const s = (id: string, deps: string[]): Slice => ({ id, title: "t", goal: "g", work: "w", verify: "v", depends_on: deps.map((slice) => ({ slice, until: "merged" as const })) });

  test("no edges, no cycles", () => {
    expect(dependencyCycles([s("a", []), s("b", ["a"])])).toEqual([]);
  });

  test("reports one cycle per loop, whichever node the walk enters from", () => {
    expect(dependencyCycles([s("b", ["c"]), s("c", ["b"]), s("a", ["b"])])).toEqual([["b", "c", "b"]]);
  });

  test("an unknown dependency is ignored here — it is already its own error", () => {
    expect(dependencyCycles([s("a", ["ghost"])])).toEqual([]);
  });

  test("a deep chain does not blow the stack", () => {
    const chain = Array.from({ length: 5000 }, (_, i) => s(`s${i}`, i === 0 ? [] : [`s${i - 1}`]));
    expect(dependencyCycles(chain)).toEqual([]);
  });
});

describe("HOW-115: a plan for a feature names its boxes and its workspace", () => {
  const FEATURE = { boxes: ["runs", "notifications", "settings"], workspaces: ["api", "web"] };
  const withFeature = { ...OPTS, feature: FEATURE };
  const QA = { path: "/runs", steps: [{ do: "open a run", expect: "it reads Waiting" }] };

  test("known slugs, neighbours, an empty `none` slice and a qa_case are accepted and carried", () => {
    const r = validateSlicePlan(plan([
      slice({ id: "a", workspace: "api", boxes: ["notifications"], neighbours: ["runs"], qa_case: QA }),
      slice({ id: "b", workspace: "web", boxes: [], neighbours: [] }),
    ]), withFeature);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.slices[0]).toMatchObject({ boxes: ["notifications"], neighbours: ["runs"], qa_case: QA });
    expect(r.plan.slices[1]).toMatchObject({ boxes: [], neighbours: [] });
    expect(uncoveredBoxes(r.plan, FEATURE.boxes)).toEqual(["settings"]);
  });

  test("an unknown slug, in boxes or neighbours, is refused naming the approved set", () => {
    const text = joined(plan([slice({ workspace: "api", boxes: ["billing"], neighbours: ["dashboard"] })]), withFeature);
    expect(text).toContain('"boxes" names "billing"');
    expect(text).toContain('"neighbours" names "dashboard"');
    expect(text).toContain("runs, notifications, settings");
  });

  test("with a feature, a slice must name a workspace, and one from the feature's set", () => {
    expect(joined(plan([slice({ boxes: [] })]), withFeature)).toContain("every slice must name one of its workspaces: api, web");
    const other = { ...withFeature, knownWorkspaces: ["api", "web", "docs"] };
    expect(joined(plan([slice({ workspace: "docs" })]), other)).toContain('workspace "docs" is not one of this feature\'s workspaces');
  });

  test("a malformed qa_case is refused; boxes that are not a list are refused", () => {
    expect(joined(plan([slice({ workspace: "api", qa_case: { path: "/", steps: [] } })]), withFeature)).toContain('"qa_case" must be');
    expect(joined(plan([slice({ workspace: "api", qa_case: { path: "/", steps: [{ do: "x" }] } })]), withFeature)).toContain('"qa_case" must be');
    expect(joined(plan([slice({ workspace: "api", boxes: "runs" })]), withFeature)).toContain('"boxes" is a string');
  });

  test("without a feature, the same plan is checked exactly as before", () => {
    expect(validateSlicePlan(plan([slice()]), OPTS).ok).toBe(true);
    expect(validateSlicePlan(plan([slice({ boxes: ["anything"] })]), OPTS).ok).toBe(true);
  });

  test("planFeatureOf reads the plan run's feature input; anything else is null", () => {
    expect(planFeatureOf(JSON.stringify({ id: "f-1", boxes: [{ slug: "runs", name: "Runs" }], workspaces: ["api"] }))).toEqual({ boxes: ["runs"], workspaces: ["api"] });
    for (const v of ["", "f-1", "{bad", undefined, JSON.stringify({ id: "f-1", boxes: ["runs"] })]) expect(planFeatureOf(v)).toBeNull();
  });
});
