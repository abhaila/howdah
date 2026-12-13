# Feature Canvas spike S2: QA engine and who owns the preview

HOW-111, part of HOW-109 (Feature Canvas). This note answers the questions phase 0 left open for
FC-8 and FC-9: which browser tool the QA agent drives (R1), whether codex can reach the preview
(R2), and who owns the preview and how two children share one workspace (R14). The target app was
Howdah's own viewer only (R15).

**Decision: the hand-written MCP server over `cdp.ts` (`engine/executors/qa-browser-mcp.ts`).**
Both candidates passed 5 of 5 runs of the same case. The tie went to dependency cost. The
hand-written server adds nothing to `package.json`. Chrome DevTools MCP is a 12 MB package, and by
default it sends usage statistics to Google, checks the npm registry for updates, sends page URLs
to CrUX, and discovers config files. Its tool list is also 24 times larger, which made every run
cost about 40% more.

## Setup

| | |
|---|---|
| Machine | macOS 26.7.3, arm64 |
| Browser (both tools) | `chrome-headless-shell` from Playwright's cache, `chromium_headless_shell-1255` (Chrome for Testing 159.0.8154.6), found by `findHeadlessBrowser()` |
| Runtime | bun 1.4.5; node 24.24.0 (mise), needed by Chrome DevTools MCP only |
| QA agent | `claude` 2.1.346, `-p`, model `sonnet`. Its only tools are one MCP server: `--tools ""` removes every built-in, and `--strict-mcp-config` removes every other server |
| Target | `bun run web` from this repo, on a free port, with a temp `HOWDAH_HOME` seeded with one finished run made by the real engine (`tools/qa-spike/seed.ts`) |
| Date | 2026-12-13 |

The case (`tools/qa-spike/case.md`, sha256 `9a61e88f4e52…`) is three plain-English steps:

1. Open `/`. Expect the Runs list to show "Rename the settings toggle".
2. Open that run. Expect its status to read "Done" and its Build tab to be selected.
3. Expect its status to read "Failed".

Step 3 is false on purpose. A run counts as passing only when the agent's verdicts are
`[pass, pass, fail]`, at least three screenshots landed in `<run dir>/qa/qa.run@1/`, and the
preview's port refused connections after the visit. A QA agent that passes everything fails this
check.

Rerun it with `tools/qa-spike/README.md`. The raw results are in `tools/qa-spike/results/`.

## R1: the two tools

| | (a) hand-written, over `cdp.ts` | (b) Chrome DevTools MCP 1.16.0 |
|---|---|---|
| Runs passed | **5 / 5** | **5 / 5** |
| Wall time per run, median (range) | 11.8 s (10.8–13.1) | 11.1 s (10.5–11.2) |
| Agent time, median | 11.3 s | 10.3 s |
| Tool calls per run | 6–7, 0 errors | 6–7, 0 errors |
| Cost per run, median | $0.032 | $0.045 |
| Tools exposed / `tools/list` size | 6 / 1.5 KB | 37 / 36.6 KB |
| Screenshots | the agent names a step; the server picks the path under `--out` | the agent passes `filePath`; the server restricts paths to `--workspace` (we pass the run dir) |
| Failure modes seen | none | none |

With five runs each, p95 is the slowest run: 13.1 s for (a) and 11.2 s for (b). Five runs is
enough to show neither tool is flaky against this target. It is not enough to tell a 1-second
difference from noise. The cost difference does not depend on run count: the larger tool list is
sent with every turn.

What the agents actually did matched what they reported. Both opened the page, took a screenshot,
read the page (`read_page` or `take_snapshot`), clicked the run, and took two more screenshots.
Both gave step 3 `fail` and cited "Done". An earlier version of the fixture run showed "The
process died inside this turn". Both agents noticed it, and both correctly refused to count it as
a "Failed" status.

### Dependency cost of (b), measured

- **Package:** `chrome-devtools-mcp@1.16.0`, Apache-2.0. Installed with `bun add --exact` into a
  temp dir, so it is not in this repo.
- **Tree:** one package with zero runtime dependencies, because everything is bundled
  (puppeteer-core and the DevTools frontend). 12 MB, 403 files, 118 JS files.
- **Runtime:** needs node `^20.19 || ^22.12 || >=23` on every runner's PATH. That is a second
  runtime next to bun. In this session mise's node 24 was first on PATH, but CLAUDE.md records
  node 16 first on this machine's PATH, which (b) would refuse.
- **Network by default, each turned off for the spike:**
  - usage statistics to Google (Clearcut): `--no-usage-statistics`, or
    `CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS`;
  - a daily npm registry check that writes `~/.cache/chrome-devtools-mcp/latest.json`:
    `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS`. Verified: with the env set, no file is written;
    without it, the file appears;
  - page URLs from performance traces sent to the CrUX API: `--no-performance-crux`;
  - config-file discovery: `CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY`.
- **Browser download:** none when `--executablePath` is given.
- **Surface:** 37 tools by default, including `evaluate_script`, performance and memory tools.
  Narrowing it takes about ten `--category*` flags.

### CLAUDE.md's dependency test, applied to (b)

- **Expensive to own, cheap to borrow?** No. What QA needs (navigate, click, type, read, screenshot,
  network log) took 282 lines on top of the 150-line `cdp.ts` client that evidence already uses.
  The MCP stdio framing is about 40 of those lines. (b)'s extras (performance traces, memory,
  emulation, a DevTools UI) are not things the QA case uses.
- **Dependency tree nameable in a sentence?** Yes: "one bundled package". But it ships a second
  runtime requirement, node 20 or newer, and four phone-home paths that each need turning off.
- **Confined to the files that need it?** It could be confined to `qa.ts`.

It fails the first part of the test. So the winner is (a), and (b) is not admitted.

**What would reopen this:** a case that needs something (b) has and (a) lacks. Examples are
file upload, dialogs, multiple tabs, or iframes. The first candidate to add to (a) would be
accessibility-tree element references (b's `take_snapshot` uids), which (b) uses to click.
(a) clicks by visible text through the real input pipeline instead.

## R2: codex

**Not checked.** `codex` is not installed on this machine (`tools/qa-spike/results/codex.json`).
`run.ts --harness codex` is written. It passes the same server through codex's per-run config,
`-c mcp_servers.qa.command=… -c mcp_servers.qa.args=[…]`, under `--sandbox workspace-write`. It
records `not-checked` until codex is present.

From codex's own documentation, not tested here:

- `--sandbox workspace-write` is a "Sandbox policy for **model-generated commands**". Its network
  switch is `sandbox_workspace_write.network_access` (boolean). The page we read does not state
  the default.
- The docs do not say whether MCP server processes that codex spawns run inside that sandbox. The
  sandbox is described as applying to "spawned commands" such as git, package managers and test
  runners.
- A loopback-only setting exists only as an experimental proxy:
  `features.network_proxy.domains` (allow/deny per domain, nothing allowed when unset) and
  `features.network_proxy.allow_local_binding` (default false).
- `-c` takes TOML values, but the docs show `mcp_servers.*` only in `config.toml` and through
  `codex mcp add`.

Why this matters less than R2 assumed: **the QA agent itself never needs the network.** In both
candidates, the MCP server opens the browser and the browser opens the connection to
`127.0.0.1:<port>`. The agent's own commands only talk to the server over stdio. So the narrowest
setting is not a network permission for the agent. It is the requirement that the harness-owned
MCP server runs outside the command sandbox.

**For phase 3a:**

1. On the first machine with codex, run `bun tools/qa-spike/run.ts --tool cdp --harness codex
   --runs 5`.
2. If the browser reaches the preview with `workspace-write` and no network setting, there is
   nothing to add: the MCP server sits outside the sandbox.
3. If it does not, the QA node declares one per-node setting:
   `sandbox_workspace_write.network_access = true` together with
   `features.network_proxy.domains = { "127.0.0.1" = "allow", "localhost" = "allow" }`. The
   setting is recorded in `agent-environment`, beside `permission_mode` and the sandbox. If the
   proxy cannot express loopback only, the QA node stays claude-only and a codex QA node parks
   `tools-unsupported` (R2's fallback).
4. Never `danger-full-access`. `codexSandbox()` is unchanged by this spike and still opens
   `workspace-write`.

## R14: who owns the preview

`engine/executors/preview.ts` is now the one way a preview starts and stops. It is factored out of
`evidence.ts` with the same behaviour: own process group, free port, temp home, a ready poll that
fails on a timeout or on the command exiting, and a group kill in `finally`. `evidence.test.ts`
passes unchanged. The refactor surfaced one subtlety: the "why not ready" reason must be read
*before* the kill, because the kill makes every preview "exit". `startPreview` returns `bootMs`.

`engine/executors/qa-lock.ts` is the workspace-wide lock, built on `log/lockfile.ts`. A dead
holder is broken, the lock is released on throw, and waits are reported through `onWait`. It is
unit-tested in `qa-lock.test.ts`.

`tools/qa-spike/queue.ts` starts two child *processes* at once on workspace `howdah`. Each owns one
preview inside the lock and kills it in its visit's `finally`
(`tools/qa-spike/results/queue.json`):

- **The second child waited 3.8 s.** Its own `run.jsonl` says so, as `chunk` events:
  ```
  waiting on the QA lock for workspace howdah (held by pid 33651) — 0s
  waiting on the QA lock for workspace howdah (held by pid 33651) — 1s
  acquired the QA lock for workspace howdah after 3.8s
  ```
- **The two previews never overlapped.** The second started 0.8 s after the first stopped.
- **Every port refused connections after its visit.** This held for both children and all 10
  measured QA runs in `run.ts`.
- **Boot time of `bun run web`:** min 408 ms, median 410 ms, max 1030 ms, over 17 boots (queue's 7
  plus run.ts's 10). The viewer bundles the app before it listens, so "ready" means "built". Two
  boots took 0.8 s and 1.0 s; nothing else was different about them.

Another reason the lock is needed: `bun run web` writes its bundle to the checkout's own
`web/public/app.{js,css}`. Two previews of one checkout booting at once would race on that file.
In phase 3a each run previews from its own worktree, but any workspace whose preview writes into
a shared place, such as a shared database, port or cache, has the same problem. That is why the
lock is per workspace and not per run.

## R15

The only app started was Howdah's viewer, from this repo, with a temp `HOWDAH_HOME` and
`HOWDAH_STUB=1`. No employer or work application was started, read or touched.

## Recommendations for phase 3a

- `qa.ts` composes `preview.ts` (start once per QA visit, `stop()` in that visit's `finally`),
  `qa-lock.ts` (around the whole visit, both `qa:replay` and the `qa.run` fallback), and
  `qa-browser-mcp.ts`, attached to claude with `--mcp-config` plus `--strict-mcp-config`.
  `tools/qa-spike/visit.ts` is that composition in about 60 lines.
- `qa.run` uses `changesFiles: false`, and its tools are the browser server only. In the spike,
  `--tools ""` was enough to keep the agent from reading or writing files, and it still passed.
  Read-only file tools can be added if a case needs them.
- Default `qaReadyTimeoutMs`: 60 s is generous for this viewer (boot is under 1.1 s). Keep 60 s as
  the default and make it a per-workspace setting for slow stacks, as R14 says. Do not lower the
  default from one fast app.
- Screenshots: the server chooses the path and the agent chooses only a name. That is what keeps
  files in the run dir without any filesystem-root negotiation.
- Lock waits: chunks were enough to read a wait after the fact. One first-class event is worth
  adding, written when a wait *starts*, so the viewer can show "waiting for QA on workspace X
  (held by run Y)". To support that, the lock file should name the holding run, not only its pid.
- Re-run R2 on a machine with codex before `qa.run` is allowed on codex.

## What landed

- `engine/executors/preview.ts`: the owned preview, now used by `evidence.ts`.
- `engine/executors/qa-lock.ts`, with tests.
- `engine/executors/qa-browser-mcp.ts`, with a stdio test against a real page, plus `cdp.ts`
  gaining `send` and `onEvent`. Existing callers are unchanged.
- `tools/qa-spike/`: the case, the seed, the visit composition, `run.ts`, `queue.ts` and the
  results. Like `tools/visual/`, it is outside `tsconfig.json`'s `include`.
  Chrome DevTools MCP appears only there, as an externally installed binary the harness launches.
  Nothing in `package.json` or `engine/` refers to it.
