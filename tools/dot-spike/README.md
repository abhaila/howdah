# DOT graph spike (HOW-105)

This directory tests one idea: a graph written as a DOT file plus one Markdown file per agent
step, compiled to the `GraphSpec` that `core/graph-spec.ts` already defines. The findings are in
`docs/designs/graph-dot-spike.md`.

**Production does not use any of this.** The registry, `graphs/local.ts`, the builder and the
engine never import it. Like `tools/visual/` and `tools/qa-spike/`, the directory is outside
`tsconfig.json`'s `include` on purpose. A test checks both facts.

| File | What it does |
|---|---|
| `dot.ts` | Tokenizes and parses the strict DOT subset. It has no dependency. Each node, edge and attribute carries its line. |
| `frontmatter.ts` | Parses the small part of YAML a step's front matter uses: scalars, inline lists and indented blocks. Each value carries its line. |
| `compile.ts` | Compiles a graph directory to a `GraphSpec`. It derives reads, merges fields and parses the condition grammar. Every error is a `DotSpikeError` naming a file and a line. |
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
