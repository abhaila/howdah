# Quickstart

In about five minutes you will have Howdah installed, checked, pointed at one of your
repositories, and running its first task.

You need [Bun](https://bun.sh), Git, the GitHub CLI (`gh`), and Claude Code or Codex, logged
in on a subscription.

Every command in an `sh` block on this page is run by `docs/quickstart.test.ts`, so the page
cannot drift from the CLI.

## 1. Install

```sh
git clone https://github.com/abhaila/howdah.git
cd howdah
bun install
```

> **Coming:** a one-command install (HOW-141). Until then, run Howdah from a clone, as shown here.

Run every command on this page from the clone. Howdah's own messages say `howdah <verb>`;
today that means `bun cli/main.ts <verb>`.

## 2. Setup

```sh
bun cli/main.ts setup
```

This creates Howdah's home, `~/.howdah`: a config file and the folders that hold your runs.
It is safe to run again. To keep the home somewhere else, set `HOWDAH_HOME`, and set it to the
same value for every command.

## 3. Doctor

```sh
bun cli/main.ts doctor
```

Doctor prints one line per check:

```text
✓ claude CLI               2.1.346 (Claude Code)
✓ claude logged in         authenticated
✗ codex CLI                not on PATH — install codex (subscription auth)
— cursor CLI               not on PATH — install cursor-agent to use it as a harness or fallback
✓ gh CLI                   gh version 2.106.1
✗ howdah up heartbeat      not running — start `howdah up`
```

`✓` is fine. `✗` needs a fix. `—` is optional, and you can leave it.

| Line | What it means | If it is not `✓` |
|---|---|---|
| `claude CLI`, `codex CLI` | The agent's CLI is installed. | Install it. You need **one** of the two. With only Claude, `✗ codex CLI` is expected and runs still work. With only Codex, put `HOWDAH_HARNESS=codex` in your shell. |
| `claude logged in`, `codex logged in` | The CLI is signed in. Installed is not signed in. | Run the login command below in a terminal, then run doctor again. |
| `cursor CLI` | An optional third agent. | Leave it. |
| `fallback chain` | The agents Howdah moves to, in order, when one runs out of allowance. | Leave it. An agent that is not set up is skipped. |
| `gh CLI` | Howdah opens and reads pull requests with `gh`. | Install it, then run `gh auth login`. |
| `git` | Git is installed. | Install it. |
| `HOWDAH_HOME`, `config`, `runs dir` | Where Howdah keeps its state. | Run step 2 again. |
| `repo <name>` | A workspace you registered still exists on disk. | Fix its path (step 4). |
| `user settings` | Agents do not load your own hooks and plugins unless you opt a workspace in. | Nothing to fix. |
| `clickable notifications` | On macOS: whether a notification opens the run when you click it. | Optional. The line names the fix. |
| `notifications` | On Linux, in place of the line above: whether `notify-send` is installed, so a waiting run can ring with no viewer open. | Optional. The line names the fix. Without it only an open viewer rings. |
| `watchdog` | On Linux only: whether the timer that rings after Howdah itself dies is running. | Optional. Run step 2 again; it installs the timer. |
| `howdah up heartbeat` | The supervisor from step 7 has run. | Expected to be `✗` until then. |

The login commands:

```sh
claude auth login
codex login
```

Doctor exits with an error while any line is `✗`. You are ready for the next step when one
agent is installed and logged in, and `gh CLI` and `git` are `✓`.

## 4. Register a workspace

A workspace is a repository Howdah may work in. Use your own name, path and test command:

```sh
bun cli/main.ts workspace add my-app ~/code/my-app --verify "npm test"
bun cli/main.ts workspace list
```

The verify command is how Howdah runs your tests when it needs evidence that a change works.

## 5. First run: a quick task

`quick-task` is the smallest graph: one agent, one goal. The agent works directly in your
folder, so start from a clean checkout.

```sh
bun cli/main.ts run quick-task --workspace my-app --id first-task \
  -i goal="Add a one-line description of this project to the top of the README"
```

`--id` names the run. Leave it out and Howdah picks an id and prints it. When the command
returns it prints how the run ended:

```text
run first-task: {"state":"finished","outcome":"success"}
```

List your runs at any time:

```sh
bun cli/main.ts runs
```

## 6. Open the viewer

```sh
bun run web
```

Open <http://localhost:4711>. Set `HOWDAH_PORT` to use another port. The Runs list shows every
run and its status. A run's page shows what the agent said and did (Build), and its steps,
pull request and timeline (Details).

On a Mac, HowdahBar puts the count of live runs and of runs that need you in the menu bar. It
is built from source; see [mac/README.md](../mac/README.md).

## 7. Parks, and how to answer one

A **park** is a run that stopped to wait for you, and says why. It is normal, not a crash.
Nothing is lost, and the run continues from the same step once you answer.

In the viewer, a parked run shows as needing you, with one card at the foot of its Build tab.
Answer there, or from a terminal:

```sh
bun cli/main.ts reply first-task "Keep the description to one sentence."
```

A reply is handed to the step when it tries again. To try a step again with nothing to add,
resume the run. You can also stop a run for now, or for good:

```sh
bun cli/main.ts resume first-task
bun cli/main.ts pause first-task
bun cli/main.ts abort first-task
```

Leave the supervisor running in a spare terminal. It restarts a run whose process died. It
does not answer a park for you.

```sh
bun cli/main.ts up
```

## 8. First ticket

`implement-ticket` is the full path: plan, build, test, review, then a pull request. `goal`
is the outcome you want. `work` is the detail, such as the text of a ticket.

```sh
bun cli/main.ts run implement-ticket --workspace my-app --id first-ticket \
  -i goal="Add a --version flag" \
  -i work="Print the version from package.json and exit 0. Add a test."
```

This needs a GitHub remote on the repository, and `gh` logged in. The run works in its own
copy of the repository (a worktree under Howdah's home), so your checkout is not touched. It
opens a pull request. It never merges one.

## Troubleshooting

When a run parks, its page in the viewer shows one of these, and the command that was running
it prints the code.

| Code | Shows as | What it means | What to do |
|---|---|---|---|
| `harness-unauthenticated` | Log in | The agent's CLI is signed out on this machine. | Log in from a terminal, then retry the step. |
| `attempt-failed` | Step failed | The step failed. | Reply with what to do differently and it will try again, or jump to another step. |
| `executor-threw` | Step errored | The step could not run. | Fix the cause below, then retry the step. |
| `context-exhausted` | Out of context | The step filled its context window and could not continue. | Reply to continue from where it stopped, or narrow the task. |
| `stuck` | Stuck | The step kept repeating a call that fails. | Reply with a way around it, or fix the cause and retry. |
| `turn-timeout` | Timed out | The step ran past its time limit and was stopped. | Reply to try again, or raise the limit for this step. |
| `no-progress` | No progress | The step changed nothing since its last visit. | Reply with what to change, steer it, or jump onward. |
| `max-visits` | Loop limit | The step reached its visit limit. | Jump onward, or reset the budget if another round is worth it. |
| `ambiguous-effect` | Did this happen? | A side effect may or may not have happened. | Check for yourself, then tell the run (below). |
| `graph-changed` | Graph changed | The graph changed since this run started. | Continue on the pinned graph or migrate to the current one. |
| `engine-error` | Runner crashed | The step keeps crashing the runner. | Fix the error below, then retry. |

"Below" is the full message under the card. "Retry the step" is `resume`. Three of these have
a command of their own.

Signed out (`harness-unauthenticated`): log in with the command from step 3, then

```sh
bun cli/main.ts resume first-ticket
```

Graph changed (`graph-changed`): `pinned` continues on the graph the run started on, and
`current` moves the run to the graph as it is now.

```sh
bun cli/main.ts resume first-ticket --graph pinned
bun cli/main.ts resume first-ticket --graph current
```

Did this happen? (`ambiguous-effect`): the park names the effect, here `worktree-create`.
Look, then answer `happened` or `not-happened`.

```sh
bun cli/main.ts resolve-effect first-ticket worktree-create happened
```

Two more, which are not parks:

- `unknown run`: the command is pointed at a different `HOWDAH_HOME` from the one the run was started in.
- The viewer's port is in use: set `HOWDAH_PORT` to another port.
