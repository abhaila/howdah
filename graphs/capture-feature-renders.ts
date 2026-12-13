/**
 * HOW-115: capture `fixtures/pre-feature-renders.json` — every agent prompt of implement-ticket,
 * implement-stacked and plan-feature, rendered and hashed by `feature-renders.ts`. Run ONCE,
 * before any prompt or graph learned about a feature; `feature-additive.test.ts` holds the
 * current tree to it. Re-running it later to make that test pass would defeat the proof.
 *
 *   bun graphs/capture-feature-renders.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { implementTicket } from "./implement-ticket";
import { implementStacked } from "./implement-stacked";
import { planFeature } from "./plan-feature";
import { renderHashes } from "./feature-renders";

const out = join(import.meta.dir, "fixtures", "pre-feature-renders.json");
writeFileSync(out, JSON.stringify(renderHashes([implementTicket, implementStacked, planFeature]), null, 2) + "\n");
console.log(`wrote ${out}`);
