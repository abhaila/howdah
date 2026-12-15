# Howdah

Howdah is a local workflow runner for agentic engineering graphs. It creates a durable run log, gives each run a workspace, drives Claude Code or Codex through graph nodes, and exposes a web UI for watching, pausing, resuming, jumping, and replying when a run needs help.

**New here? Start with the [five-minute quickstart](docs/quickstart.md):** install, check your machine, and start a first run.

## Install

Howdah ships as one `howdah` binary for macOS (Apple silicon and Intel) and Linux (x64). It
carries the viewer, the prompts and the map's grammars, so no clone and no Bun are needed.

```sh
brew install abhaila/howdah/howdah     # Homebrew
bunx howdah setup                      # or run it through npm, no install
```

Then:

```sh
howdah --version     # version and commit
howdah setup         # create ~/.howdah
howdah doctor        # check git, gh and the agent CLIs
howdah up            # the supervisor
howdah web           # the viewer, on http://localhost:4711
```

### On Linux

- **Notifications.** With no viewer open, a waiting run rings through `notify-send`
  (`sudo apt install libnotify-bin`, or your distribution's libnotify package). Without it no
  system notification is sent and only an open viewer's browser notification rings;
  `howdah doctor` says which you have on its `notifications` line.
- **The watchdog.** `howdah setup` installs a systemd user timer (`howdah-watchdog.timer`) that
  runs `howdah watchdog` every minute, so a waiting run still rings after Howdah itself dies.
  `howdah doctor` reports it on its `watchdog` line. Where `systemctl --user` is not usable (a
  container, WSL without systemd) setup says so; run `howdah watchdog` every minute from cron
  instead. To remove it: `systemctl --user disable --now howdah-watchdog.timer`.
- **Opening a terminal.** "Log in" on a run that parked on a logged-out agent opens the
  terminal named by `$TERMINAL`, else `x-terminal-emulator`. The run folder opens with
  `xdg-open`.

On macOS the watchdog is a launchd job installed by hand from `watchdog/howdah-watchdog.plist`.

Everything below writes commands as `bun cli/main.ts …`, which is how Howdah runs from a
clone. With the binary installed, read that as `howdah …`.

Three things need a clone and are refused by the installed binary with a reason: a graph
written as a `.ts` module (a graph saved as a directory works), `new-graph`, and the prompt
revision loop. To build the binary yourself: `bun install/build.ts --target host` writes
`dist/howdah-<os>-<arch>`.

## From source

The development workflow runs Howdah directly from this repository with Bun.

## Requirements

- Bun
- Git
- `gh` authenticated with GitHub, for PR publication and PR probes
- Claude Code CLI and/or Codex CLI, depending on which harness your graph uses

Check your machine with:

```sh
bun cli/main.ts doctor
```

## First setup

Install dependencies:

```sh
bun install
```

Create the local Howdah home:

```sh
bun cli/main.ts setup
```

By default Howdah stores local state in `~/.howdah`. You can keep a separate development home by setting `HOWDAH_HOME` on every command:

```sh
export HOWDAH_HOME=~/.howdah-demo
bun cli/main.ts setup
```

Use the same `HOWDAH_HOME` for the CLI, supervisor, and web server. If a command says `unknown run`, it usually means that process is pointed at a different home.

## Persistence model

Howdah is intentionally local-first. A home directory contains the durable state:

```text
~/.howdah/
  config.json
  heartbeat.json
  attention/
  repos/
    <workspace>/
      worktrees/
        <run-id>/
  runs/
    <run-id>/
      run.jsonl
      runner.pid
      control.json
```

The important file is `runs/<run-id>/run.jsonl`. It is the append-only event log for the run and is what the UI, resume flow, timeline, thread, and logs views read.

## Register workspaces

Register a local repository:

```sh
bun cli/main.ts workspace add sequence-web /path/to/sequence-web
```

Register or clone from GitHub:

```sh
bun cli/main.ts workspace add-github owner/repo
```

List configured workspaces:

```sh
bun cli/main.ts workspace list
```

## Run the supervisor

The supervisor keeps `heartbeat.json` fresh and resumes unfinished runs when their runner process has died. Leave it running in one terminal:

```sh
bun cli/main.ts up
```

For a one-shot check:

```sh
bun cli/main.ts up --once
```

Parked runs that still need a reply and paused runs are not auto-resumed.

## Run the web UI

Start the UI:

```sh
bun run web
```

Then open:

```text
http://localhost:4711
```

Use another port when needed:

```sh
HOWDAH_PORT=4712 bun run web
```

The run page shows the active run, graph, thread, logs, persistence paths, and controls for pause, resume, abort, jump, reply, and opening the run folder.

## Start a run

List available graphs:

```sh
bun cli/main.ts graphs
```

Start a run against a registered workspace:

```sh
bun cli/main.ts run implement-ticket \
  --workspace sequence-web \
  -i goal="Implement the ticket requirements" \
  -i work="Describe the ticket, branch, issue, or desired change"
```

Useful run-level overrides:

```sh
bun cli/main.ts run implement-ticket \
  --workspace sequence-web \
  --id implement-ticket-example \
  --harness codex \
  --model gpt-5.6-sol \
  --effort medium \
  --permission-mode full-access \
  -i goal="..." \
  -i work="..."
```

If you later install or wrap the CLI as `howdah`, the same commands work without the `bun cli/main.ts` prefix.

## Control a run

Pause:

```sh
bun cli/main.ts pause <run-id>
```

Resume:

```sh
bun cli/main.ts resume <run-id>
```

Reply to a parked run:

```sh
bun cli/main.ts reply <run-id> "Continue; no extra input from me."
```

Jump to a node after pausing:

```sh
bun cli/main.ts jump <run-id> delivery.fix_ci "Focus on the failing required checks."
```

Abort:

```sh
bun cli/main.ts abort <run-id>
```

Show known runs:

```sh
bun cli/main.ts runs
```

## Create a graph

Scaffold a new graph:

```sh
bun cli/main.ts new-graph my-graph --kind custom
```

Other kinds:

```sh
bun cli/main.ts new-graph docs-pass --kind doc
bun cli/main.ts new-graph research-pass --kind research
bun cli/main.ts new-graph code-pass --kind code
```

The scaffolder creates the graph, creates prompt files, updates the graph catalog, regenerates prompt ids, and validates the result.

## Development checks

Run tests:

```sh
bun test
```

Run type and prompt checks:

```sh
bun run check
```

Build the installable binary and prove it from an empty directory:

```sh
bun install/build.ts --target host
HOWDAH_BINARY=dist/howdah-darwin-arm64 bun test install/binary.test.ts
```

## Troubleshooting

`unknown run`: make sure the CLI command, supervisor, and web server are using the same `HOWDAH_HOME`. The run page shows its home and run folder in the Details drawer (`Ctrl+I` / `⌘I`), under Persistence.

Run is stuck with no movement: check whether the run is parked, paused, or has no live runner. The run's Details drawer shows `Runner: alive` or `not running` under Persistence; the event log is at `runs/<run-id>/run.jsonl`.

PR probe does not see checks: verify `gh auth status` and confirm the PR was published. Probe nodes rely on GitHub state, including required checks.

Port is already in use: set `HOWDAH_PORT`, for example `HOWDAH_PORT=4712 bun run web`.

Claude or Codex limits are reached: use run-level harness/model overrides, or configure graph/node defaults so fallback nodes use the matching harness model family.

## License

Howdah is released under the [MIT License](LICENSE).

Third-party material bundled in this repository keeps its own licence: the Atkinson Hyperlegible Next and DM Mono fonts are under the SIL Open Font License 1.1 ([`web/public/fonts/OFL.txt`](web/public/fonts/OFL.txt)), and the files copied from shadcn/ui are under the MIT License. [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) lists each one with its notice.
