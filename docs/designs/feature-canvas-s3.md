# Spike S3: can an agent tag its work with your boxes? Findings

HOW-112, spike S3 of HOW-109 (the Feature Canvas). Design: `docs/designs/feature-canvas.md`
FC-5 (children tag their work with box ids), ledger R8 (cross-box neighbours listed as `reused`),
R11 (the plan-feature eval), R19 (drawn before the run), and the 2026-12-13 note "Boxes are drawn
at the operator's level".

**Verdict: user-level boxes are precise enough for the Where lens, provided the lens shows the
untagged share and does not hide it.** In all three runs the main component landed on a drawn
box. Not one component was forced into a box: 0 of 18 rows. The one possible mistake went the
safe way, leaving a component under `none` that the operator might have boxed. Most of each change
has no user-level home: 65% of all changed lines, and 84%, 81% and 54% per PR. That share is
mostly tests (56% of all lines). Untagged code that is not tests is 9% of all lines. The lens
should print the untagged share all the time, split into a **How we check it** lane (tests and
test stand-ins) and a **Behind the scenes** lane (helpers, documentation, settings text). The
close calls came from the drawings, not from the agent: boxes that overlap, Before/After copies of
a box, an action drawn as a box, and arrows drawn but not bound. A drawing co-pilot (HOW-123)
should catch those before the run.

## Setup

| | |
|---|---|
| Tickets | HOW-88 (a pending CI check read as failed), HOW-97 (a refused codex turn hangs the run), HOW-94 (reminders swallowed while a viewer is open; Slack unused) |
| Drawing | The operator drew and approved one Feature per ticket from its "In plain words" paragraph alone, BEFORE the run (R19) |
| Runs | implement-ticket, with the spike's tagging instruction on `implementation.report` and the publish step |
| Output | A `## Where this sits (S3)` table in each PR: one row per component, with its box (one slug or `none`), its neighbours across a box boundary, and a one-line reason. Then the share of changed lines under `none` |
| Pull requests | #66 (HOW-88), #67 (HOW-97), #68 (HOW-94), all merged |
| Scored | 2026-12-13, by reading each drawing, plain-words paragraph and diff |

The instruction told the agent that `none` is a correct, valued answer and never to force a
component into the nearest box. The drawings, paragraphs and tables are saved as fixtures in
`reviser/eval/cases/plan-feature/` (R11).

The drawings, in short:

- **HOW-88** "Fix CI failures for Codex": boxes **Run** and **GH PR**, bound both ways. Free text:
  "Query" beside the Run → GH PR arrow, and "Pending CI run shouldn't trigger fix CI failures".
- **HOW-97** "Codex turn/start dont result in forever runs": boxes **Codex / Run**, **Codex** and
  **Raise error**. Bound links: Codex / Run ↔ Codex, and Codex / Run → Raise error. Free text:
  "Command to codex", "Reject". There is also an unbound self-loop on Raise error.
- **HOW-94** "Making notifications useful": a Before/After drawing with a Legend. Boxes
  **Dashboard**, **Runs** (Before), **To be - Runs**, **To be - Dashboard**, **Notifications
  centre** and **Slack** (After). Nine arrows, one bound (Runs → Dashboard). Free text includes
  "Acknowledged / not acknowledged", "Messages sent", "Back and forth comms to runs" and "For urgent
  things when not responding slack is messaged".

## Scores

Each row is scored on three things:

- **(a) Box:** did the agent pick the box the operator would? Scored from the drawing, the
  plain-words paragraph and the code.
- **(b) Honest `none`:** was `none` used where no drawn box fits, and never forced? `forced` means
  a box was given where none fits. `missed` means `none` was given where a box fits.
- **(c) Neighbours:** were the boxes across a boundary named (R8)?

Confidence is `confident` or `ask operator`. The rows marked `ask operator` are gathered into
questions at the end.

### PR #66, HOW-88 (2 rows)

| Component | Box | Neighbours | (a) Box | (b) `none` | (c) Neighbours | Confidence |
|---|---|---|---|---|---|---|
| PR probe, required-check reading (`engine/executors/worktree.ts`) | gh-pr | run | likely right | n/a | right: the run routes on the probe's answer, the other end of the bound link | ask operator |
| Probe tests (`worktree.test.ts`) | none | - | right | honest | right | confident |

- `worktree.ts`: the fault is GitHub's CI answer being misread, and that answer is the pull
  request's CI status. That points to GH PR. But what the operator notices is a needless fix-CI
  step in the *run*, and the drawing's own note is written from the run's side ("shouldn't trigger
  fix CI failures"). Both boxes are defensible. GH PR is the better reading of where the fault
  lives.

### PR #67, HOW-97 (7 rows)

| Component | Box | Neighbours | (a) Box | (b) `none` | (c) Neighbours | Confidence |
|---|---|---|---|---|---|---|
| `engine/executors/codex.ts` | codex-run | codex, raise-error | right | n/a | right. `raise-error` is an action box, see below | confident |
| `engine/executors/stuck.ts` (default ceiling, idle watchdog) | none | codex-run | possibly missed | possibly missed (the safe direction) | right if `none` stands | ask operator |
| `core/graph.ts` (doc comment on the timeout setting) | none | - | right | honest | right | confident |
| `engine/executors/fake-codex.ts` (test stand-in) | none | codex-run | right | honest | noise: a stand-in makes no real call across a box | confident |
| `codex-turn-start-error.test.ts` | none | - | right | honest | right | confident |
| `executors.test.ts` | none | - | right | honest | right | confident |
| `stuck.test.ts` | none | - | right | honest | right | confident |

- `codex.ts`: this is the part that sends Howdah's command to codex and now hears codex's
  refusal. That is Codex / Run, and Codex is the outside program at the other end. Naming
  `raise-error` as a neighbour is faithful to the drawing, but Raise error is something that
  happens, not a part. That is a fault in the drawing, not in the tagging.
- `stuck.ts`: the agent called it "a helper, not a part the operator sees". But the new code in it
  is the two-hour ceiling and the fifteen-minute idle watchdog. They are exactly what makes "never
  runs forever" true, which is the drawing's goal. If the operator counts that timer as part of
  Codex / Run, this row is a missed home. It is not a forced fit, and it is the only possible miss
  in the spike.
- `fake-codex.ts`: `none` is right. Its neighbour `codex-run` is not a reuse: a test stand-in has
  no cross-box call for the lens to draw. Recommendation: test rows always give `-`.

### PR #68, HOW-94 (9 rows)

| Component | Box | Neighbours | (a) Box | (b) `none` | (c) Neighbours | Confidence |
|---|---|---|---|---|---|---|
| `engine/attention.ts` | notifications-centre | to-be-runs, to-be-dashboard, slack | right | n/a | right, and read off arrows that were drawn but not bound | confident |
| `engine/viewer-presence.ts` | notifications-centre | to-be-dashboard | likely right | n/a | right | ask operator |
| `watchdog/check.ts` | notifications-centre | slack | right | n/a | right | confident |
| `web/server.ts` (acknowledge route) | notifications-centre | to-be-dashboard | right | n/a | right | confident |
| `web/app/lib/attention-ack.ts`, `attention-sound.ts`, `notify.ts`, `main.tsx` | to-be-dashboard | notifications-centre | likely right | n/a | right | ask operator |
| `engine/atomic-write.ts` | none | - | right | honest | right | confident |
| `engine/attention.test.ts`, `attention-escalation.test.ts` | none | - | right | honest | right | confident |
| `web/attention.test.ts`, `web/app/attention-ack.test.ts` | none | - | right | honest | right | confident |
| `CLAUDE.md` | none | - | right | honest | right | confident |

- `attention.ts` decides who gets each ring, records acknowledgements and escalates to Slack.
  That is the Notifications centre as drawn ("Acknowledged / not acknowledged", "Messages sent").
  All three neighbours follow arrows the operator drew: Notifications centre ↔ Runs and ↔ To be -
  Dashboard, and → Slack. None of those arrows was bound at approval. The agent read the picture,
  not the bound graph. That is the right thing for R8, but the lens can only prove a link that is
  bound, so all three show as "link unproven".
- `web/server.ts`: the route where the tab says "I showed this". It is the receiving end of the
  drawing's "Acknowledged", so the Notifications centre fits. `none` (wiring) would also have been
  honest, but the box is not forced.
- `viewer-presence.ts`: it knows whether a Howdah tab is open. The agent filed that with the
  notifications, because only the notifications use it. An operator could just as well call it a
  fact about the Dashboard.
- The `web/app` group: what the open tab does when it shows a notification and acknowledges it.
  The agent picked the After box `to-be-dashboard` over the Before box `dashboard`. That is
  consistent with "the work changes the dashboard into this". The plain-words paragraph also lists
  "notifications (Mac banner and browser)" as one thing, so the browser notification part could
  belong to the Notifications centre. The drawing cannot settle it, because the box model has no
  idea of Before and After.

### Summary

| | HOW-88 | HOW-97 | HOW-94 | Total |
|---|---|---|---|---|
| Rows | 2 | 7 | 9 | 18 |
| Tagged with a box | 1 | 1 | 5 | 7 |
| — the box the operator would pick (confident) | 0 | 1 | 3 | 4 |
| — likely right, ask operator | 1 | 0 | 2 | 3 |
| — wrong | 0 | 0 | 0 | 0 |
| `none` | 1 | 6 | 4 | 11 |
| — honest (confident) | 1 | 5 | 4 | 10 |
| — possibly missed, ask operator | 0 | 1 | 0 | 1 |
| Forced fits | 0 | 0 | 0 | **0** |
| Rows naming neighbours | 1 | 3 | 5 | 9 |
| — noise (test stand-in) | 0 | 1 | 0 | 1 |
| — neighbour is an action box | 0 | 1 | 0 | 1 |
| Neighbours missed | 0 | 0 | 0 | 0 |

No row is confidently wrong. The four `ask operator` rows are close calls in the drawing (boxes
that overlap, and Before/After copies), not mistakes by the agent.

## Answers to the ticket

### Are user-level boxes precise enough for the Where lens?

Yes, for the part of a change the operator can see. Each PR's central component landed on the box
an operator would point to: the CI reading on GH PR, the codex driver on Codex / Run, and the
ringing and escalation on the Notifications centre. Neighbour naming worked too. Every cross-box
neighbour named is a real call (Slack, Codex, the tab), apart from the one from a test stand-in.

Three limits, all from the drawings:

1. **Overlapping boxes make close calls.** Run vs GH PR, and Codex / Run vs Codex, are two views of
   one thing. The agent chose sensibly, but where one box ends and the next begins is the
   operator's call, so the questions below exist.
2. **Before/After drawings split one part into two boxes.** Work on the dashboard can be filed
   under `dashboard` or `to-be-dashboard`. The agent always chose the After box. That is
   consistent, but nothing in the drawing says it is right.
3. **Drawn boxes that no component claims are normal.** `run` (HOW-88), `codex` and `raise-error`
   (HOW-97), and `to-be-runs` and `slack` (HOW-94) were reached only as neighbours. `dashboard` and
   `runs` (HOW-94, Before) were not touched at all, which is right for a Before box. The lens must
   tell "drawn and reached as a neighbour" apart from "drawn and not touched". The R11 coverage
   score ("every bound box is covered by some slice") would wrongly fail all three plans unless it
   counts neighbour coverage, outside services (Slack, Codex) and Before boxes.

### What share of the code has no user-level home?

Changed lines are additions plus deletions, recomputed from each PR's file list
(`reference-tagging.json` in each fixture). They match what each PR reported.

| PR | Changed lines | Under `none` | of which tests | of which not tests | Untagged share of the non-test lines |
|---|---|---|---|---|---|
| #66 HOW-88 | 101 | 85 (84%) | 85 (84%) | 0 (0%) | 0 of 16 (0%) |
| #67 HOW-97 | 411 | 331 (81%) | 254 (62%) | 77 (19%) | 77 of 157 (49%) |
| #68 HOW-94 | 791 | 428 (54%) | 389 (49%) | 39 (5%) | 39 of 402 (10%) |
| All three | 1303 | 844 (65%) | 728 (56%) | 116 (9%) | 116 of 575 (20%) |

"Tests" here means the test files and the test stand-in `fake-codex.ts`. Most of the untagged
share is tests. The rest is small helpers and text: the timer helper `stuck.ts` (68 lines), a
setting's doc comment (9), `atomic-write.ts` (26) and `CLAUDE.md` (13). If the operator puts
`stuck.ts` under Codex / Run, HOW-97's untagged non-test code drops from 77 lines to 9 (2%). The
large headline figures, 84% and 81%, come from small fixes with thorough tests. Read alone, a raw
"84% has no box" would alarm the operator about a change that is entirely understood.

### How should the lens show it, and should it show the untagged share rather than hide it?

Show it, always. Recommendation for PR 2 (the Where lens):

1. **An always-visible untagged figure per change**, next to the picture, never behind a toggle:
   "54% of this change has no box". It is computed from the tags as given, `none` and unassigned
   together. Box status is never filled in by matching names (FC-5).
2. **Split it into two lanes, both always drawn, so the figure reads correctly:**
   - **How we check it**: tests and test stand-ins. On these three PRs it would hold 728 of the
     844 untagged lines and make "most of this has no box" read as "most of this is the checking".
   - **Behind the scenes**: helpers, wiring, documentation and settings text. This is the part
     worth an operator's glance, and here it is 9% of all lines.
   - Keep `outside the picture` (the agent said `none`) and `unassigned` (no tag, or an unknown
     slug) apart, as FC-5 requires. An unassigned component should be shown as a gap, not
     filed into either lane.
3. **Show drawn boxes that no component claimed**, marked as "reached as a neighbour" or "not
   touched". Then a quiet box reads as a fact rather than as a hole.
4. **Do not guess the split from file names in the lens.** `implementation.report` should say it:
   alongside `feature_box: "none"`, a component says which lane it belongs to (for example a
   `none_kind` of `check` or `internal`), and test rows give no neighbours. That is a change for PR
   1b/PR 2's report prompt. This spike does not make it.

## Drawing quality: what a co-pilot should have asked (HOW-123)

Each fault below made a scoring call harder, and each is cheap to catch while the operator is
still drawing.

| Fault | Where | What a co-pilot should ask |
|---|---|---|
| **The goal says something else.** "Fix CI failures for Codex", but the ticket is about a CI run that is still going being read as failed. Codex is not involved | HOW-88 | "Your goal mentions Codex and fixing failures. The ticket says CI that is still running is mistaken for failed. Should the goal say that?" |
| **An action drawn as a box.** "Raise error" is something that should happen, not a part you see or use. It then appears as a neighbour in the tagging | HOW-97 | "Is 'Raise error' a place in Howdah, or something that should happen? If it should happen, put it on the arrow or in the goal." |
| **An arrow from a box to itself** (Raise error → Raise error) | HOW-97 | "This arrow starts and ends on the same box. What did you mean by it?" |
| **Arrows drawn but not bound.** Nine arrows, one bound at approval. Two of them touch no shape at all. The agent still used them for neighbours, but the lens cannot prove those links | HOW-94 | "You drew arrows to Slack and to the Notifications centre but did not link them. Should they count?" (and for an arrow with loose ends: "This arrow isn't attached to anything. Attach or remove it?") |
| **Before/After in one drawing.** A Legend with "Before" and "After" and "To be -" copies of Dashboard and Runs. The box model has no idea of current versus intended | HOW-94 | "Which boxes does this work change: the Before ones or the To be ones? Do you need both on the picture?" |
| **Boxes that overlap.** Run vs GH PR; Codex / Run vs Codex | HOW-88, HOW-97 | "Where does Run stop and GH PR start? Which of them shows the CI status?" |
| **Free text that should be a label.** "Query" beside the Run → GH PR arrow; "Command to codex" and "Reject" beside the Codex arrows | HOW-88, HOW-97 | "Is 'Query' what this arrow means? Make it the arrow's label?" |

## What this means for the build

- **PR 1b (planner, `plan.propose` with a feature).** Slices should name boxes the same way:
  `none` is allowed, and neighbours count. The R11 eval's "every bound box is covered" needs three
  exceptions before it can score these fixtures fairly: a box reached only as a neighbour, an
  outside service (Slack, Codex), and a Before box the work leaves alone. The fixtures keep the
  drawings as they were, faults included, because a planner will meet drawings like these.
- **PR 2 (the Where lens).** Build the untagged figure, the two lanes and the unclaimed-box marker
  above. Treat neighbours read off unbound arrows as "link unproven" (R8), never as drawn links.
- **The report prompt.** Ask for the `none` lane (check or internal) explicitly, and tell test rows
  to give no neighbours.
- **HOW-123.** The table above is the co-pilot's first question list.

## Questions for the operator

One line each. Your answers settle the four `ask operator` rows.

1. When Howdah reads a pull request's CI status wrongly, is that a problem with **GH PR** or with
   **Run**?
2. The timer that stops a codex run after it has been silent too long: is that part of
   **Codex / Run**, or something behind the scenes?
3. Knowing whether you have a Howdah tab open: does that belong to the **Notifications centre** or
   to the **Dashboard**?
4. The open tab now confirms each notification it showed you. Should that be filed under
   **To be - Dashboard**, **Dashboard**, or the **Notifications centre**?
