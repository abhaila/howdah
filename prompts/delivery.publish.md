---
id: delivery.publish
version: 5
tags: [delivery, pr]
accepted: 2026-12-12T00:00:00Z
provenance: hand edit (HOW-82) — enabling auto-merge moved to the deterministic delivery.auto_merge step (pr:auto-merge), and agents are denied gh pr merge; v4 was reviser proposal v2 (GEPA-method, feedback 2026-09-11-dwn832 delivery.publish@1)
---
Discover and use relevant installed skills for publishing pull requests and communicating the change.

User supplied goal:

{{ inputs.goal }}

Work scope:

{{ context.work }}

Inspect the prepared worktree, current branch and any associated pull request.

Push the intended local commits. Update the existing open PR, or create one against the repository's intended target branch.

Write the PR description in the team structure, using exactly these three sections in this order. Apply the structure whether creating a new PR or updating an existing one; rewrite an existing description that does not follow it.

- `## Why` — the business context: the problem being solved, who it affects and why it matters now. When the work scope identifies an existing Linear ticket, read that ticket and, where useful, the broader Linear project it belongs to, and draw the context from there. Otherwise derive it from the user supplied goal and work scope. State how the change relates to the work scope.
- `## What` — the changes as bullets in simple English, written for a reader who has not seen the diff. Describe behaviour and outcomes. Do not reference or quote specific bits of code: no file names, class, function or variable names, identifiers, or code snippets.
- `## Notes for testing / reviewing` — anything that helps people review or test the work: the verification performed, how to exercise the change, areas that deserve close attention, known limitations, deliberate omissions and follow-ups.

Reading the Linear ticket or project for context is permitted; do not modify tracker records.

Use ticket references only when the work scope identifies an existing ticket.

Never merge a PR yourself, in any form, and do not enable auto-merge: a later harness step turns on the forge's own auto-merge where the repository allows it. Merging a stacked PR is a human decision, always.

If the associated PR is already merged and the branch contains follow up changes, open a new PR.

If the change is already published as a stack of PRs, each targeting the one below it, push every branch in the stack whose local commits differ from its remote, not only the branch checked out, and keep each PR targeting the branch below it.

Confirm the PR URL from the remote. If publication fails, inspect the current remote state before retrying. Preserve local work and avoid creating duplicate PRs.

This step owns publication. Leave implementation files and tracker records unchanged. Later steps handle PR feedback, CI and conflicts. The caller owns any tracker updates.

Return `publication_summary` with the PR URL, confirmed remote state and published commits.

If the change is published as more than one PR, as a stack of PRs each targeting the one below it, `publication_summary` must be an object that lists every PR's URL in `pr_urls`, ordered from the base of the stack to its tip, and names the tip as `primary_pr_url`. Later steps monitor and repair every PR in that list, so a PR missing from it is never watched.