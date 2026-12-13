/**
 * HOW-116 (FC-7, T13 "ADR export golden"): featureAdr() byte for byte against the golden file —
 * decisions on boxes, on no box, and on a box unbound since the approval.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { adrFiles, featureAdr } from "./feature-adr";

const GOLDEN = join(import.meta.dir, "fixtures", "feature-adr.golden.md");

const input = {
  state: {
    name: "Checkout redesign",
    goal: "One-page checkout: address, shipping and payment on a single screen, with the API doing the validation.",
    workspaces: ["acme-api", "acme-web"],
    // "legacy-cart" was on revision 2 and has been unbound since; "queue" was renamed after approval
    boxes: [{ slug: "web-app", name: "Web app", element_id: "e1" }, { slug: "api", name: "API", element_id: "e2" }, { slug: "queue", name: "Job queue", element_id: "e3" }],
    decisions: [
      { id: "d1", text: "Validate the address in the API, not the browser", tradeoff: "One more round trip per keystroke pause; one source of truth for what a valid address is.", boxes: ["api", "web-app"] },
      { id: "d2", text: "Ship behind a per-tenant flag", tradeoff: "", boxes: [] },
      { id: "d3", text: "Retire the legacy cart\nafter launch", tradeoff: "Two carts to support for a month.", boxes: ["legacy-cart"] },
    ],
  },
  revision: {
    revision: 2,
    at: "2026-12-10T09:30:00.000Z",
    boxes: [{ slug: "web-app", name: "Web app", element_id: "e1" }, { slug: "api", name: "API", element_id: "e2" }, { slug: "queue", name: "Queue", element_id: "e3" }],
  },
  pictureFile: adrFiles("checkout-redesign-abc123", 2).picture,
};

test("featureAdr matches the golden ADR byte for byte", () => {
  const out = featureAdr(input);
  if (process.env.UPDATE_GOLDEN === "1") require("node:fs").writeFileSync(GOLDEN, out);
  expect(out).toBe(readFileSync(GOLDEN, "utf8"));
});

test("names: approved names win; an unbound box is said, not dropped; no box is the whole feature", () => {
  const out = featureAdr(input);
  expect(out).toContain("**Applies to:** API, Web app");
  expect(out).toContain("**Applies to:** the whole feature");
  expect(out).toContain("**Applies to:** legacy-cart (not on the approved drawing)");
  expect(out).toContain("![Checkout redesign, revision 2](checkout-redesign-abc123-revision-2.png)");
  expect(out).toContain("### Retire the legacy cart after launch");
});

test("no decisions says so; the output is deterministic", () => {
  const none = { ...input, state: { ...input.state, decisions: [] } };
  expect(featureAdr(none)).toContain("No decisions were pinned to this feature.");
  expect(featureAdr(input)).toBe(featureAdr(input));
  expect(adrFiles("f-1", 3)).toEqual({ markdown: "f-1-adr.md", picture: "f-1-revision-3.png" });
});

test("core/feature-adr.ts is node-free (the browser builds the download)", () => {
  const src = readFileSync(join(import.meta.dir, "feature-adr.ts"), "utf8");
  expect([...src.matchAll(/^import[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!).filter((i) => i.startsWith("node:") || i.startsWith("bun"))).toEqual([]);
});
