#!/usr/bin/env python3
"""Generate the howdah graph `build-slice` from `implement-ticket-deep-review`.

Changes, and only these:
  1. Input `deps.base`: the branch the slice starts from, diffs against and targets.
  2. The eight-lens panel runs ONCE. A rejection goes to panel_fix.implement -> panel_fix.verify ->
     panel_fix.check (checks each finding was fixed; no new review), at most 2 rounds, then park.
  3. delivery.auto_merge between publish and probe_pr (queues only; skips stacked PRs). It also
     makes the graph stackable, so `build-slice-stacked` is registered automatically.
  4. Every diff in report, lenses and verdict is taken against origin/<deps.base>.
  5. Prompts: Gradle in the foreground with logs under build/; local_review does not reject
     only for missing evidence; plan_review bounded at 3.
"""
import json, re, shutil, sys
from pathlib import Path

HOME = Path.home() / ".howdah"
SRC, DST = "implement-ticket-deep-review", "build-slice"
G, P = HOME / "graphs", HOME / "prompts"

src = (G / f"{SRC}.ts").read_text()
head = "export const spec: GraphSpec = "
i = src.index(head) + len(head)
j = src.index("\n};", i) + 2
spec = json.loads(src[i:j])

spec["name"] = DST
spec["description"] = ("Deliver one slice of a PR stack from a given base branch: reviewed implementation, "
                       "the eight-dimension PR review run once, fixes checked against its findings, and an open PR on that base")
spec.pop("drafted", None)
spec["fields"].append({"key": "deps.base", "kind": "text", "scope": "sticky",
                       "description": "the branch this slice starts from, diffs against and opens its PR on: main, a PR's head branch, or a stack base"})
spec["fields"].append({"key": "panel_fix.remaining", "kind": "text", "scope": "sticky",
                       "description": "the PR review findings that the last check found still not fixed, as JSON"})
spec["inputs"] = ["goal", "work", "deps.base"]

nodes = {n["id"]: n for n in spec["nodes"]}
for n in spec["nodes"]:
    if isinstance(n.get("prompt"), str):
        n["prompt"] = n["prompt"].replace(f"{SRC}.", f"{DST}.")
nodes["create_worktree"]["reads"] = ["deps.base"]
for nid, n in nodes.items():
    if nid.startswith("pr_review.") or nid in ("implementation.report", "delivery.publish"):
        n["reads"] = sorted(set(n.get("reads", [])) | {"deps.base"})
nodes["implementation.plan_review"]["maxVisits"] = 3
nodes["pr_review.verdict"]["writes"] = nodes["pr_review.verdict"]["writes"] + ["panel_fix.remaining"]

new_nodes = [
    {"id": "panel_fix.implement", "title": "Fix the PR review findings", "class": "implementation", "kind": "agent",
     "prompt": f"{DST}.panel_fix.implement",
     "reads": ["goal", "work", "implementation_plan", "implementation_summary", "review_findings", "panel_fix.remaining", "verify.result"],
     "writes": ["implementation_summary"], "maxVisits": 2},
    {"id": "panel_fix.verify", "title": "Run the checks after the fixes", "class": "implementation", "kind": "command",
     "run": "verify:run", "reads": [], "writes": ["verify.result"]},
    {"id": "panel_fix.check", "title": "Check each finding was fixed", "class": "pr_review", "kind": "agent",
     "prompt": f"{DST}.panel_fix.check",
     "reads": ["goal", "work", "deps.base", "review_findings", "implementation_summary", "verify.result"],
     "writes": ["review_verdict", "panel_fix.remaining"], "readOnly": True, "reviewsWorkOf": ["panel_fix.implement"]},
    {"id": "delivery.auto_merge", "class": "delivery", "kind": "command", "run": "pr:auto-merge",
     "reads": ["publication_summary"], "writes": []},
]
idx = next(k for k, n in enumerate(spec["nodes"]) if n["id"] == "delivery.publish")
spec["nodes"][idx:idx] = new_nodes[:3]
idx = next(k for k, n in enumerate(spec["nodes"]) if n["id"] == "delivery.publish") + 1
spec["nodes"][idx:idx] = [new_nodes[3]]

def is_edge(e, f, t):
    return e["from"] == f and e["to"] == t
edges = [e for e in spec["edges"]
         if not is_edge(e, "pr_review.verdict", "implementation.plan_review")
         and not is_edge(e, "delivery.publish", "delivery.probe_pr")]
assert len(edges) == len(spec["edges"]) - 2, "expected to drop exactly two edges"
rej = {"op": "equals", "key": "review_verdict", "value": "reject"}
ok = {"op": "equals", "key": "review_verdict", "value": "pass"}
k = next(k for k, e in enumerate(edges) if e["from"] == "delivery.probe_pr")
edges[k:k] = [
    {"from": "pr_review.verdict", "to": "panel_fix.implement", "when": rej},
    {"from": "panel_fix.implement", "to": "panel_fix.verify"},
    {"from": "panel_fix.verify", "to": "panel_fix.check"},
    {"from": "panel_fix.check", "to": "delivery.publish", "when": ok},
    {"from": "panel_fix.check", "to": "panel_fix.implement", "when": rej},
    {"from": "delivery.publish", "to": "delivery.auto_merge"},
    {"from": "delivery.auto_merge", "to": "delivery.probe_pr"},
]
# a changed repair is verified before its review, as in implement-ticket (stackedFrom needs the step)
k = next(k for k, e in enumerate(edges) if is_edge(e, "delivery.repair_check", "delivery.review_repairs"))
edges[k:k + 1] = [{"from": "delivery.repair_check", "to": "delivery.verify"},
                  {"from": "delivery.verify", "to": "delivery.review_repairs"}]
idx = next(k for k, n in enumerate(spec["nodes"]) if n["id"] == "delivery.repair_check") + 1
spec["nodes"][idx:idx] = [{"id": "delivery.verify", "class": "delivery", "kind": "command", "run": "verify:run",
                           "reads": [], "writes": ["verify.result"]}]
spec["edges"] = edges

(G / f"{DST}.ts").write_text(
    "/**\n * build-slice: generated from implement-ticket-deep-review by make-build-slice.py.\n"
    " * The eight-lens PR review runs once; its findings are fixed and checked, not re-reviewed.\n */\n"
    'import { buildGraph, type GraphSpec } from "/Users/abhaila/code/howdah/core/graph-spec";\n\n'
    f"export const spec: GraphSpec = {json.dumps(spec, indent=2)};\n\nexport const graph = buildGraph(spec);\n")

# ---- prompts ---------------------------------------------------------------------------------
GRADLE = ("\n\nRun Gradle and other long checks in the FOREGROUND, never in the background, and write their logs "
          "under the worktree's `build/` directory, not `/tmp`. Wait for the result before you go on.\n")
BASE_DIFF = ("against `origin/{{context.deps.base}}`: `git diff $(git merge-base HEAD origin/{{context.deps.base}})..HEAD`. "
             "Review only this slice's commits; changes below that base belong to other pull requests")

def edit(name, fn):
    p = P / f"{DST}.{name}.md"
    s = p.read_text(); s2 = fn(s)
    assert s2 != s, f"no change made to {name}"
    p.write_text(s2)

for f in P.glob(f"{SRC}.*.md"):
    step = f.name[len(SRC) + 1:]
    d = P / f"{DST}.{step}"
    shutil.copyfile(f, d)
    d.write_text(d.read_text().replace(f"id: {SRC}.", f"id: {DST}.", 1))

for lens in ["complexity", "concurrency", "hex", "money", "readability", "security", "tests", "transactions", "verdict"]:
    edit(f"pr_review.{lens}", lambda s: s.replace("against the merge base of its base branch", BASE_DIFF))
edit("pr_review.verdict", lambda s: s.replace(
    "because a rejection sends these findings back to re-planning and implementation.",
    "because a rejection sends these findings to a fix step. This panel runs ONCE for this slice: the fixes are "
    "checked against this list and the panel does not run again, so list every blocker and major now. "
    "Also write panel_fix.remaining as an empty JSON findings list: {\"findings\": []}."))
edit("implementation.report", lambda s: s.replace(
    "Find the commit this branch started from (`git merge-base HEAD origin/HEAD`, or the default branch's name in place of `HEAD` if that is not set)",
    "Find the commit this branch started from: `git merge-base HEAD origin/{{context.deps.base}}`"))
edit("implementation.local_review", lambda s: s + (
    "\n\nDo not reject only because evidence is missing, such as a test run you did not see. The evidence step "
    "runs the checks; name the missing evidence in your findings as minor.\n"))
for step in ["implementation.implement", "implementation.implement_review", "delivery.fix_ci",
             "delivery.address_reviews", "delivery.resolve_conflicts", "delivery.revise_repairs", "delivery.publish"]:
    edit(step, lambda s: s + GRADLE)
edit("delivery.publish", lambda s: s + (
    "\nOpen the pull request with base `{{context.deps.base}}` (`gh pr create --base {{context.deps.base}}`), not the "
    "default branch, unless they are the same. When the base is not the default branch, open it as a draft and "
    "say in the first line of the description which pull request it stacks on.\n"))

(P / f"{DST}.panel_fix.implement.md").write_text("""---
id: build-slice.panel_fix.implement
version: 1
---
You fix the findings of the pre-submission PR review for this slice. The review ran once and will not run again: your fixes are checked against its list.

Ticket goal: {{context.goal}}
Work: {{context.work}}
Implementation plan: {{context.implementation_plan}}
Implementation summary: {{context.implementation_summary}}
Findings of the PR review: {{context.review_findings}}
Still not fixed after the last check (empty on the first round; when present, fix THESE): {{context.panel_fix.remaining}}
Latest test run: {{context.verify.result}}

1. Fix every blocker and major finding. Fix a minor one only when the fix is small and safe.
2. Add or change the tests a finding names. A fix to behaviour needs a test that fails without it.
3. Keep the change inside this slice. Do not refactor code that no finding names.
4. Commit the fixes with a message that names the findings.

Write implementation_summary: the previous summary, then a list with one line for each finding: its file and issue, and what you changed, or why you did not change it.

Run Gradle and other long checks in the FOREGROUND, never in the background, and write their logs under the worktree's `build/` directory, not `/tmp`. Wait for the result before you go on.
""")
(P / f"{DST}.panel_fix.check.md").write_text("""---
id: build-slice.panel_fix.check
version: 1
---
You check that the findings of the pre-submission PR review were fixed. This is NOT a new review: do not look for new problems, and do not raise new findings. You only review: do not edit files, commit or push.

Ticket goal: {{context.goal}}
Work: {{context.work}}
Findings that were to be fixed: {{context.review_findings}}
What the fixer says it did: {{context.implementation_summary}}
Latest test run: {{context.verify.result}}

Read the diff of the fixes: `git log -p $(git merge-base HEAD origin/{{context.deps.base}})..HEAD`, newest commits first.

1. If the latest test run failed or did not run, set review_verdict to reject.
2. For each blocker and major finding, decide: fixed, or not fixed. A finding the fixer declined with a sound reason counts as fixed.
3. Set review_verdict to pass if every blocker and major finding is fixed and the tests pass. Otherwise reject.

Write panel_fix.remaining in the same JSON shape as the review findings, keeping ONLY the findings that are still not fixed, each with a fix instruction. Write an empty findings list on a pass.
""")
print("wrote", G / f"{DST}.ts")
