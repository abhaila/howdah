# The golden eval set (HOW-100)

Cases mined from real implement-ticket runs of THIS repository that failed or parked somewhere,
for the paired A/B harness (`reviser/eval/ab.ts`). `MINED.md` lists every candidate, kept or
skipped, with the reason. Do not edit a case by hand: mine again.

```bash
bun reviser/eval/mine.ts --workspace howdah            # rewrites implement/ and local-review/, split.json, MINED.md
```

## Two families

| dir | step under test | one case per | repo | oracle |
|---|---|---|---|---|
| `implement/` | `implementation.implement` | run with a failure point whose PR merged | `repo.sha`: the main-line commit the squash was applied onto | `fromCommit`: the human-merged change's own test files, run with the suite's stub settings |
| `local-review/` | `ticket.local_review` | rejecting review whose head the run then changed, plus the last passing review of each merged run (the clean control) | `repo.sha`: the merge-base on main, plus `change.diff`, the reviewed change | the verdict alone (`verdict_only`) |

Nothing in an oracle comes from feedback the reviser reads: a builder is scored by tests a human
merged, a reviewer by the verdict its run's history proved right. A review case does not match the
reviewer's findings against patterns, because patterns written from those findings would be the
leakage this set exists to avoid — it is labelled `verdict_only`, honestly.

## The split

By RUN, so every case from one run is on one side: `sha256(run id)` read as a fraction below 0.6
is held out. A run's side depends on its own id alone, so mining again as runs accumulate never
moves a run across. `split.json` lists both sides.

- The reviser (`reviser/revise.ts`) never reads a held-out run's feedback or trajectories.
- `ab.ts --stamp` over these cases runs the HELD-OUT side unless `--split` says otherwise.

## Running an A/B (spends tokens)

```bash
bun reviser/eval/ab.ts --cases reviser/eval/cases/golden/implement --split heldout \
  --a prompts/implementation.implement.md --b reviser/proposals/<id>.vN.proposal.md \
  --stamp reviser/proposals/<id>.vN.proposal.md
bun reviser/eval/ab.ts --cases reviser/eval/cases/golden/local-review --split heldout \
  --a prompts/ticket.local_review.md --b reviser/proposals/<id>.vN.proposal.md \
  --stamp reviser/proposals/<id>.vN.proposal.md
```

A dry run is `HOWDAH_STUB=1` in front of either: every run parks and nothing is spent. Each case
materialises a full tree of this repo at its commit, and the builder oracle runs `bun install`
and the merged tests, so a real run takes a while per case. Add `--repeat 3` for a paired
permutation test over per-case pass rates.

## Privacy

The repo is public. Only runs whose workspace is this repo are read (any other run is counted
from its first line and never opened further); every string is scrubbed of home paths, emails,
tokens, the Linear workspace and the miner's own names (read from the machine, never stored); a
patch that scrubbing would change is skipped, not edited; and `reviser/eval/golden.test.ts`
checks every committed file.
