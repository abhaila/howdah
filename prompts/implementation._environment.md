---
id: implementation._environment
version: 1
tags: [implement-ticket, implement-slice, improve-codebase, partial]
provenance: HOW-15 — the environment contract, Option A. The operator registers how to set up and start the workspace (`workspace setup`, `workspace preview`) and a build step is told it, from config, never from a guess. Each block renders only when the workspace has that command, so a workspace with no contract renders nothing new; a partial, never run on its own
---
{{#if context.worktree.setup_command}}

## Setting up this workspace

The operator registered `{{ context.worktree.setup_command }}` as this workspace's setup command (it installs dependencies). This comes from the workspace's configuration, not a guess. Run it once in the worktree before you build, test or start anything, and again only if you change a dependency manifest.
{{/if}}{{#if context.worktree.preview_command}}

## Running the app

The operator registered `{{ context.worktree.preview_command }}` as the command that starts this workspace's app, run from the worktree. `{port}` in it stands for a free port, which it also receives as $PORT and $HOWDAH_PORT. If you start it to check your work, pick a free port, and stop it before you finish.
{{/if}}
