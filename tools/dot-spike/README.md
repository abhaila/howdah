# DOT graph spike (HOW-105)

This directory tests one idea: a graph written as a DOT file plus one Markdown file per agent
step, compiled to the `GraphSpec` that `core/graph-spec.ts` already defines. The findings are in
`docs/designs/graph-dot-spike.md`.

**HOW-133 moved the parser and the compiler into `core/`** (`core/dot.ts`,
`core/dot-frontmatter.ts`, `core/graph-dot.ts`), where `graphs/local.ts` loads a local graph
written as DOT through them. What is left here is the part production does not use: the two
converted built-ins, and the prompt-library mode they need (an empty body means the shared
prompt `prompts/<id>.md`, and includes expand). Nothing outside `tools/` imports this directory,
and like `tools/visual/` and `tools/qa-spike/` it is outside `tsconfig.json`'s `include` on
purpose. A test checks both facts.

| File | What it does |
|---|---|
| `compile.ts` | Reads a graph directory and calls `core/graph-dot.ts` `compileGraphDot` with a prompt library, so the equivalence test runs against the same compiler a local graph is loaded with. `DotSpikeError` is `GraphDotError`. |
| `graphs/quick-task/` | The conversion of `graphs/quick-task.ts`. Its body is inline, byte-identical to the library prompt. |
| `graphs/implement-ticket/` | The conversion of `graphs/implement-ticket.ts`: 30 steps and 38 edges. Each step file holds front matter only, so its empty body means the shared prompt `prompts/<id>.md`. |
| `dot-spike.test.ts` | Proves equivalence against the fixtures that `graphs/spec-equivalence.test.ts` pins today, and tests that each error gives the right file and line. |

```bash
bun test tools/dot-spike

# typecheck (tools/ is outside tsconfig's include, so add it for one run)
printf '{"extends":"./tsconfig.json","include":["tools/dot-spike"]}' > tsconfig.dotspike-tmp.json \
  && bun node_modules/typescript/lib/tsc.js --noEmit -p tsconfig.dotspike-tmp.json; rm tsconfig.dotspike-tmp.json
```

To compile a directory by hand:

```ts
import { compileGraphDir } from "./tools/dot-spike/compile";
const { spec, notes } = compileGraphDir("tools/dot-spike/graphs/implement-ticket", { promptsDir: "prompts" });
```
