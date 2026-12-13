---
id: review._verify_result
version: 3
tags: [implement-ticket, implement-slice, partial]
provenance: HOW-40 — the behavioural-evidence block every implementation reviewer includes ({{> review._verify_result }}); moved verbatim out of slice.local_review v2, plus the not-checked reading; a partial, never run on its own. v2 (HOW-83): reads `base` (the same command at the merge-base) and `integrity` (the mechanical test-tampering check), and makes an integrity finding blocking. v3 (HOW-85): reads `repro` — the reproduction test at base and at HEAD on a bug ticket — and says a tests criterion there may cite only its fail-to-pass pair
---
## Behaviour: the workspace's tests, run against this code

Deterministic — `verify.run` ran the workspace's configured test command in the worktree after the implementation, not an agent. It is the only evidence in this review that the code runs. `outcome` is `pass` (exit 0), `fail` (non-zero exit or `timed_out`), or `not-checked` (nothing was run — `reason` says why). `commit` names what it ran against; `dirty` means uncommitted changes were on top of it. `output_tail` is the end of the output; `facts` is the command's final JSON line, when it printed one.

The same command also ran at the base. `base` is its outcome at the merge-base with the branch's base (`base.commit`), in a clean checkout. Read it next to the HEAD outcome to see what this change broke or fixed: `fail` at base and `pass` at HEAD is a fix, `pass` at base and `fail` at HEAD is a regression. A base that failed for environment reasons, such as missing dependencies in a fresh checkout, says so in its `output_tail`. `integrity` is a mechanical check of the diff from the base for a weakened suite. Its `findings` list test files deleted (`deleted-test`), tests newly skipped or `.only`-ed (`skipped-test`), assertions removed (`fewer-assertions`) and test-runner config or test globs changed (`test-config`). `checked: false` means it could not run, and `reason` says why.

{{ context.verify.result }}

How to read it:

- A `fail` verify outcome is a blocking finding: reject, quoting the failing tests from `output_tail` as the evidence, unless you have verified in the code that every failure predates this change and is outside the work scope — then say so in the finding rather than passing silently.
- A `not-checked` verify outcome is never a pass: the code was not run, so any claim in the summary that tests pass is unverified. Say so explicitly in your findings or summary, with its `reason`, and judge the behaviour by reading the code and its tests. Do not reject for it alone.
- A `pass` verify outcome on a `commit` other than the one under review, or `dirty`, verifies only what it ran against: note it.
- Any `integrity.findings` entry is a blocking finding. Quote each one (its `kind`, `file` and `detail`) in your findings, and reject unless the diff shows the removal or skip is what the work scope asks for. Then say why in the finding. While there are findings, a `pass` is not evidence that the work is done. The harness refuses `verify.result` as acceptance evidence, and refuses to let any `tests` criterion flip at all. Leave those criteria false. The operator can waive one.
- When there is a `repro` entry, this is a bug or behaviour ticket and a reproduction test was written before the build (`files`, run with `command`). `head` is its outcome on this code; `base` is its outcome at the merge-base with HEAD's copy of the test copied in; `fail_to_pass` is true only when it failed at base on a real non-zero exit and passed at HEAD. That pair is the only evidence that the reported bug is fixed. A `tests` criterion may flip only by citing `verify.result` while `fail_to_pass` is true; the harness refuses any other evidence for it, including a command you ran yourself. When `fail_to_pass` is false, leave those criteria false and say which half failed.
- A `repro.base` that failed for an environment reason — missing dependencies, a missing tool, an import or syntax error in the test itself, visible in its `output_tail` — is not a reproduction even though `fail_to_pass` is true. Leave the tests criteria false and say so in your findings.
- A `repro.head` that fails is a blocking finding, like a failing suite: the reported bug is not fixed.
- A `repro` of `{"required": false, "reason": ...}` means the reproduce step decided this ticket reports no wrong behaviour, so no reproduction ran and the tests criteria are judged as above. If the ticket does report behaviour that is wrong today, that decision is a blocking finding: quote its `reason` and say what the reproduction should have asserted.
