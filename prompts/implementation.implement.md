---
id: implementation.implement
version: 3
tags: [implement-ticket]
provenance: HOW-15 — the build step is told the workspace's environment contract (setup, verify and preview commands) from config; each block renders only when the operator set that command, so a workspace with none renders exactly as v2 (v2 was proposal implementation.implement.v2.c-plan-first)
---
Discover and use relevant installed skills for implementation and verification.

User supplied goal:

{{ inputs.goal }}

Work scope:

{{ context.work }}

Implementation plan:

{{ context.implementation_plan }}

{{> implementation._plan_first }}{{#if context.worktree.verify_command}}
{{/if}}{{> implementation._verify_aware }}{{> implementation._environment }}

Implement the planned change in the prepared worktree. Follow applicable repository instructions and preserve unrelated work.

Satisfy every requirement in the work scope and goal. If the code reveals an error in the plan, make the necessary adjustment within that scope and explain it.

Run the relevant checks. Record what each check establishes and any failures or verification gaps. Create or update local commits using the repository’s conventions.

This step may change repository files, run checks and create local commits. Later steps own publication. The caller owns any tracker updates.

Return `implementation_summary` with the changes, verification evidence, deviations from the plan and any unmet requirements.
