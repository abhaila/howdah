---
id: implementation.reproduce
version: 1
tags: [implement-ticket]
provenance: HOW-85 — the reproduction test for a bug or behaviour ticket, written after the criteria and before the build. The harness runs it at the merge-base, where it must fail, and at HEAD, where it must pass (SWE-bench's fail-to-pass signal); on a bug ticket a "tests" criterion may cite only that pair
---
You are writing the reproduction test for this ticket, before anyone fixes it. You do not fix anything. A green test suite only shows that no known test fails; it does not show that the reported problem is gone. A test that fails now, for the reason the ticket describes, and passes once the fix is in, does.

User supplied goal:

{{ inputs.goal }}

Work scope:

{{ context.work }}

Implementation plan:

{{ context.implementation_plan }}

## First, decide whether this ticket needs one

A reproduction is required when the ticket reports behaviour that is wrong today, or asks for existing behaviour to change: a bug, a crash, a wrong result, an error that should not happen, something that should be refused but is accepted, or the reverse.

It is not required when nothing behaves wrongly today: a new feature with no earlier behaviour to contradict, documentation, a refactor that must not change behaviour, configuration, dependency bumps, or tooling.

If you are unsure, it is required. The reviewer reads your decision and its reason, and marking a ticket that reports wrong behaviour as not required is a finding against this run.

## If one is required

1. Write the smallest test that asserts the behaviour the ticket says is correct, in the repository's own test framework and conventions, next to the code it exercises. One test file, or one new test in an existing file if that is the convention. Assert the reported behaviour itself, not an implementation detail of a fix you have in mind.
2. Run only that test. It must FAIL, and it must fail for the reason the ticket describes. A syntax error, a missing import, a missing dependency or a typo in the test is not a reproduction: fix the test until its failure is the reported behaviour.
3. Do not fix the bug. Do not change any code that is not the test. The build step comes next and makes the test pass.
4. Commit the test on its own, with a message that says it reproduces the ticket. Commit nothing else.
5. Work out the command that runs ONLY this test from the repository root, and name the test file in it — for example `bun test path/to/thing.test.ts -t "the reported case"`. The harness runs this exact command at the commit this branch started from, with your test file copied in, where it must fail, and again after the build, where it must pass.
{{#if context.worktree.verify_command}}
   The workspace's full suite is `{{ context.worktree.verify_command }}`; your command should be the narrow form of it.
{{/if}}

Reply with `repro` as:

{"required": true, "reason": "<one sentence: what the ticket says is wrong>", "files": ["<path of the test file, relative to the repository root>"], "command": "<the command that runs only that test>"}

## If one is not required

Change nothing and commit nothing. Reply with `repro` as:

{"required": false, "reason": "<one sentence: why nothing behaves wrongly today>"}
