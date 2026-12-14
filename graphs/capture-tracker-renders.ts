/**
 * HOW-143: capture `fixtures/pre-tracker-renders.json` — every agent prompt of the five graphs
 * the issue-tracker setting reaches (implement-ticket, implement-stacked, improve-codebase,
 * implement-slice, plan-feature), rendered and hashed by `feature-renders.ts` with each optional
 * input at its default. Run ONCE, before any prompt or graph learned about a tracker;
 * `tracker-additive.test.ts` holds a `linear` workspace's renders to it. Re-running it later to
 * make that test pass would defeat the proof.
 *
 *   bun graphs/capture-tracker-renders.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inputDefaults } from "../core/graph";
import { implementTicket } from "./implement-ticket";
import { implementStacked } from "./implement-stacked";
import { improveCodebase } from "./improve-codebase";
import { implementSlice } from "./implement-slice";
import { planFeature } from "./plan-feature";
import { renderHashes } from "./feature-renders";

const out = join(import.meta.dir, "fixtures", "pre-tracker-renders.json");
const graphs = [implementTicket, implementStacked, improveCodebase, implementSlice, planFeature];
writeFileSync(out, JSON.stringify(renderHashes(graphs, (g) => inputDefaults(g.def)), null, 2) + "\n");
console.log(`wrote ${out}`);
