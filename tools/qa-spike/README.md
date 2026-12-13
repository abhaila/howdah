# QA spike (HOW-111, Feature Canvas S2)

This directory holds the measurement harness behind `docs/designs/feature-canvas-s2.md`. Like
`tools/visual/`, it is outside `tsconfig.json`'s `include` on purpose. The target app is always
Howdah's own viewer (`bun run web`), running with a temp `HOWDAH_HOME` seeded with one finished
run (R15).

| File | What it does |
|---|---|
| `case.md` | The plain-English QA case. Its identity is the sha256 of its text. |
| `seed.ts` | Seeds the one fixture run with the real engine. |
| `visit.ts` | One QA visit: the workspace QA lock, then one owned preview, then the body, then a kill in `finally`, then a check that the port is closed. |
| `run.ts` | The R1 comparison. It drives a `claude -p` QA agent through one MCP server, N times. Spends tokens: about $0.03–0.05 per run on sonnet. |
| `queue.ts` | R14. Two child processes on one workspace lock, plus boot timing. Spends no tokens. |
| `results/` | The JSON the findings note quotes. |

```bash
# (b) is never a repo dependency. Install the exact pin into a temp dir first:
mkdir -p /tmp/qa-spike-cdmcp && cd /tmp/qa-spike-cdmcp \
  && echo '{"private":true}' > package.json && bun add chrome-devtools-mcp@1.16.0 --exact

bun tools/qa-spike/run.ts --tool both --runs 5            # R1: needs node >= 20 on PATH for (b)
bun tools/qa-spike/run.ts --tool cdp --harness codex      # R2: records not-checked without codex
bun tools/qa-spike/queue.ts --boots 5                     # R14
```

Set `$HOWDAH_BROWSER` to use a headless browser other than Playwright's cached
`chrome-headless-shell`. Set `$QA_SPIKE_CDMCP` if (b) is installed somewhere other than
`/tmp/qa-spike-cdmcp`.
