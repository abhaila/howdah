---
id: implementation.plan
version: 2
tags: [implement-ticket]
provenance: hand edit (HOW-143) — says how to read the ticket when the workspace's tracker is GitHub Issues, and that there is none to read when it has no tracker, each in an `{{#if}}` block, so a linear workspace renders exactly as v1; v1 was ported from Orbital implement-ticket
---
Discover and use relevant installed skills for planning and communicating the plan.

User supplied goal:

{{ inputs.goal }}

Work scope:

{{ context.work }}

Read the supplied work scope, relevant linked context and applicable repository instructions. Inspect the affected code and tests. For ticket-based work, read the identified ticket.{{#if context.tracker.github}} The tracker is GitHub Issues: read the issue with `gh issue view <number> --comments`.{{/if}}{{#if context.tracker.none}} This workspace has no issue tracker: the goal and work scope above are the whole ticket, so do not look for one anywhere else.{{/if}}

Plan the changes needed to satisfy the work scope. Use the goal to guide decisions without expanding that scope. Choose the smallest implementation that meets every requirement.

Explain the required behaviour, affected components, implementation order and how each acceptance criterion will be verified. Ground decisions in the inspected code.

Return the plan as `implementation_plan`. Leave repository files and tracker records unchanged.

Later steps will implement and publish the changes.
