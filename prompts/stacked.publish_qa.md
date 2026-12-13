---
id: stacked.publish_qa
version: 1
tags: [delivery, pr, stacked]
provenance: HOW-117 — stacked.publish plus the same trailing QA block as delivery.publish_qa, so a stacked slice's PR carries its "QA run by this PR" section too; graphs/qa-prompts.test.ts holds the copy minus its block equal to the original byte for byte
---
{{> delivery.publish }}

## This change is stacked on another slice

This run belongs to a larger feature whose slices are built by separate runs, each with its own branch and PR.
{{#if context.deps.base}}
Its branch is stacked on `{{ context.deps.base }}` — another slice's branch, which has its own PR. Create or update this run's PR with `{{ context.deps.base }}` as its BASE branch, not the repository's default branch, so reviewers see only this slice's commits. Do not push, rebase or edit `{{ context.deps.base }}`; it belongs to the other run.
{{/if}}
If this run's branch is no longer stacked on another slice's branch (its base already merged and this branch was replayed onto the default branch), target the repository's default branch.

These pull requests belong to the slices this one depends on. They are NOT this run's, so never list them in `publication_summary`:

{{ context.deps.prs }}

`publication_summary` MUST be an object, even for a single PR: list this run's own PR URLs in `pr_urls` (base of this run's own stack first) and name the tip as `primary_pr_url`. A prose summary is refused, because the next steps would not be able to tell this run's PR from the PRs it is stacked on.
{{#if context.qa_case}}

## QA run by this PR

This slice came with a QA case, and the harness ran it against the worktree's preview before review. The result:

{{ context.qa.result }}

Add a section `## QA run by this PR` after the three sections above. List every step in order, one line each: the step number, what it did (`do`), its verdict (`pass`, `fail` or `not-checked`) and the reason in plain words. Start the section with the overall `status`, and when it is `not-checked` with no steps, say the case was not run and give its `reason`. Do not call a step passed that the result does not show as `pass`, and do not link the screenshots: they live in the run directory, not in the repository.
{{/if}}