---
id: complete_ticket
version: 2
tags: [implement-ticket]
provenance: hand edit (HOW-143) — closes a GitHub issue through `gh`, and updates nothing when the workspace has no tracker, each in an `{{#if}}` block, so a linear workspace renders exactly as v1; v1 was ported from Orbital implement-ticket
---
Discover and use relevant installed skills for completing tickets and communicating delivery results.

User supplied goal:

{{ inputs.goal }}

Ticket:

{{ context.work }}

Publication summary:

{{ context.publication_summary }}

Confirm from the remote that the PR delivering this work has merged. Verify that the merged change satisfies the ticket and goal. Identify any ticket-related changes that remain unpublished before marking the work complete.

Mark the supplied ticket done using its tracker’s workflow.{{#if context.tracker.github}} The tracker is GitHub Issues: when the ticket above names an issue, check it with `gh issue view <number>`. A merged PR whose description said `Closes #<number>` has already closed it; otherwise close it with `gh issue close <number> --comment` and give the merged PR's link in the comment.{{/if}}{{#if context.tracker.none}} This workspace has no issue tracker, so there is no ticket record to update: confirm the merge, and say in `completion_summary` that nothing was filed and nothing needed closing.{{/if}}

If the ticket is already complete, verify the recorded delivery evidence and avoid duplicate updates. Leave parent, sibling and unrelated tickets unchanged.

This step may update the supplied ticket's completion record. Leave repository files, commits, branches and pull requests unchanged.

Return `completion_summary` with the ticket’s confirmed status, merged PR link and delivery evidence.

A follow-up step cleans up the worktree.
