---
id: delivery.publish_qa
version: 2
tags: [delivery, pr]
provenance: HOW-143 — follows delivery.publish v7 (the tracker blocks), so a linear workspace renders exactly as v1; v1 was HOW-117 — delivery.publish v6 plus one trailing block, shown only when the slice has a QA case: the PR description gains a "QA run by this PR" section, one line per step with its verdict (R13). A copy rather than a bump, because improve-codebase and implement-slice share delivery.publish; graphs/qa-prompts.test.ts holds the copy minus its block equal to the original byte for byte
---
Discover and use relevant installed skills for publishing pull requests and communicating the change.

User supplied goal:

{{ inputs.goal }}

Work scope:

{{ context.work }}

Inspect the prepared worktree, current branch and any associated pull request.

Push the intended local commits. Update the existing open PR, or create one against the repository's intended target branch.

Write the PR description in the team structure, using exactly these three sections in this order. Apply the structure whether creating a new PR or updating an existing one; rewrite an existing description that does not follow it.

- `## Why` — the business context: the problem being solved, who it affects and why it matters now. {{#if context.tracker.linear}}When the work scope identifies an existing Linear ticket, read that ticket and, where useful, the broader Linear project it belongs to, and draw the context from there. Otherwise derive it{{/if}}{{#if context.tracker.github}}When the work scope identifies an existing GitHub issue, read it with `gh issue view <number> --comments` and draw the context from there. Otherwise derive it{{/if}}{{#if context.tracker.none}}Derive it{{/if}} from the user supplied goal and work scope. State how the change relates to the work scope.
- `## What` — the changes as bullets in simple English, written for a reader who has not seen the diff. Describe behaviour and outcomes. Do not reference or quote specific bits of code: no file names, class, function or variable names, identifiers, or code snippets.
- `## Notes for testing / reviewing` — anything that helps people review or test the work: the verification performed, how to exercise the change, areas that deserve close attention, known limitations, deliberate omissions and follow-ups.

## The harness's own test run

Deterministic — the harness, not an agent, ran the workspace's configured test command in the worktree. This is the latest run, after the most recent change. It is the only evidence this step has of whether the tests pass.

{{ context.verify.result }}

What the fields mean:

- `outcome` is `pass` (exit 0), `fail` (non-zero exit or `timed_out`) or `not-checked` (nothing was run; `reason` says why). `command` is what ran and `commit` is the commit it ran against; `dirty` means uncommitted changes were on top of it. `output_tail` is the end of its output.
- `base` is the same command at the merge-base (`base.commit`, taken against `base.ref`) in a clean checkout. `fail` at base and `pass` at HEAD is a fix; `pass` at base and `fail` at HEAD is a regression. A base that could not run says why in `base.reason` or `base.output_tail`.
- `integrity` is a mechanical check of the diff from the base for a weakened suite. `findings` lists test files deleted (`deleted-test`), tests newly skipped (`skipped-test`), assertions removed (`fewer-assertions`) and test configuration changed (`test-config`), each with its `kind`, `file` and `detail`. `checked: false` means the check could not run, and `reason` says why.
- `repro`, when present, is the reproduction test for a bug ticket: its outcome at HEAD and at base, and `fail_to_pass`, which is true only when it failed at base and passed at HEAD.

Open `## Notes for testing / reviewing` with a short "Tests run by the harness" list that states:

- the HEAD outcome, with the command and the commit it ran against;
- for `not-checked`, that the tests were not run, with its `reason` in plain words;
- for `fail`, the failing tests as named in `output_tail`;
- the base outcome, and whether the change reads as a fix, a regression or neither;
- every integrity finding, by its `kind`, `file` and `detail`, or that there were none, or that the check could not run and why;
- when there is a `repro` entry, its HEAD and base outcomes and whether it failed before the change and passes after it.

These bullets may name the command, the outcome and the test files: that is the evidence, not a reference to code. Do not claim that tests pass beyond what this result shows. A `pass` that comes with integrity findings is not evidence that the work is done, so say so beside the findings.

{{#if context.tracker.linear}}Reading the Linear ticket or project for context is permitted; do not modify tracker records.

{{/if}}{{#if context.tracker.github}}Reading the GitHub issue with `gh issue view` for context is permitted; do not edit, comment on or close issues.

{{/if}}Use ticket references only when the work scope identifies an existing ticket.

Never merge a PR yourself, in any form, and do not enable auto-merge: a later harness step turns on the forge's own auto-merge where the repository allows it. Merging a stacked PR is a human decision, always.

If the associated PR is already merged and the branch contains follow up changes, open a new PR.

If the change is already published as a stack of PRs, each targeting the one below it, push every branch in the stack whose local commits differ from its remote, not only the branch checked out, and keep each PR targeting the branch below it.

Confirm the PR URL from the remote. If publication fails, inspect the current remote state before retrying. Preserve local work and avoid creating duplicate PRs.

This step owns publication. Leave implementation files and tracker records unchanged. Later steps handle PR feedback, CI and conflicts. The caller owns any tracker updates.

Return `publication_summary` with the PR URL, confirmed remote state and published commits.

If the change is published as more than one PR, as a stack of PRs each targeting the one below it, `publication_summary` must be an object that lists every PR's URL in `pr_urls`, ordered from the base of the stack to its tip, and names the tip as `primary_pr_url`. Later steps monitor and repair every PR in that list, so a PR missing from it is never watched.{{#if context.qa_case}}

## QA run by this PR

This slice came with a QA case, and the harness ran it against the worktree's preview before review. The result:

{{ context.qa.result }}

Add a section `## QA run by this PR` after the three sections above. List every step in order, one line each: the step number, what it did (`do`), its verdict (`pass`, `fail` or `not-checked`) and the reason in plain words. Start the section with the overall `status`, and when it is `not-checked` with no steps, say the case was not run and give its `reason`. Do not call a step passed that the result does not show as `pass`, and do not link the screenshots: they live in the run directory, not in the repository.
{{/if}}