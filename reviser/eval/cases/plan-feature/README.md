# plan-feature case set: drawn features (R11, from spike S3)

Three Features the operator drew BEFORE an implement-ticket run (R19), each from its ticket's
"In plain words" paragraph alone, plus how that run's agent tagged its work with the drawn boxes.
They came out of spike S3 (HOW-112). The findings are in `docs/designs/feature-canvas-s3.md`.

They are the inputs for the `plan.propose` eval that `docs/designs/feature-canvas.md` R11 asks
for, given a feature. That eval scores three things: every slice names at least one known box,
every bound box is covered by some slice, and each slice has a non-empty `qa_case`.

| Case | Ticket | Pull request |
|---|---|---|
| `01-pending-ci` | HOW-88: a pending required check read as CI failed | #66 |
| `02-codex-turn-start` | HOW-97: a refused codex turn hangs the run | #67 |
| `03-reminders-slack` | HOW-94: reminders swallowed while a viewer is open; Slack unused | #68 |

## Files in each case

- `feature.json`: the approved drawing, as data. `goal` is the goal as drawn, verbatim. `boxes`
  are `{slug, name}` and `links` are `{from, to, label}` over slugs, with the same field names as
  `log/feature-events.ts`. Only bound links are in `links`. Arrows that were drawn but not bound
  are in `unbound_arrows`, with the endpoints given as the shapes' text (`null` when an arrow
  touches no shape). `notes` holds every other piece of text on the canvas. The drawings are kept
  as drawn, faults included: 01's goal is wrong, 02 has an action box ("Raise error"), and 03 is a
  Before/After drawing with one bound link out of nine arrows. A planner has to cope with
  drawings like these.
- `plain-words.md`: the ticket's "In plain words" paragraph, verbatim. This is the text the
  operator drew from.
- `reference-tagging.json`: the run's `## Where this sits (S3)` table, transcribed row by row,
  with each row's files and changed lines (additions plus deletions), whether the row is tests,
  the share under `none`, and the PR's file list. It is ONE agent's tagging, scored in the
  findings note. It is not ground truth: four rows there are marked `ask operator`.

- `scoring.json` (HOW-115): what the R11 eval needs beyond the drawing. `base_commit` is the
  commit before the ticket's pull request; the eval plans against that tree, not the fix.
  `outside_service` and `before_box` are S3's exceptions to "every bound box is covered", and
  `why` cites the finding behind each. A box is also covered when a slice names it as a
  neighbour. `plan-feature.eval.test.ts` checks the rules are fair: each case's reference
  tagging, turned into slices, covers every box.

## Running the eval

```bash
bun reviser/eval/plan-feature.eval.ts --score-only        # spends tokens: three claude plan-mode runs
```

It renders the real `plan.propose` with the case's feature (the same JSON `claimAndLaunchPlan`
sends). It runs `claude` read-only in a detached worktree at `base_commit` and scores the plan
with `reviser/eval/plan-feature-score.ts`. The first full run is recorded as
`reviser/eval/plan-feature.baseline.json`.

## Why there is no case.json

`reviser/eval/ab.ts` picks up every subdirectory that has a `case.json` and refuses one without
a `graph` and an `oracle`. These cases have neither yet, so a `case.json` here would make `ab.ts`
reject the directory. The runner and its oracle come with the planner work (PR 1b), and that is
when each case gets its `case.json`. HOW-115 runs these cases through their own runner
(`plan-feature.eval.ts`), not `ab.ts`, so they still have none.

## Privacy

Nothing here is copied from `$HOWDAH_HOME` except the drawings' labels and goals: no feature
ids, no scene files, no images. The paragraphs and tables are already public in the tickets'
pull requests.
