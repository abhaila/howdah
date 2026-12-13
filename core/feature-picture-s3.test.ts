/**
 * HOW-124: the Picture checks against spike S3's three drawings (reviser/eval/cases/plan-feature/,
 * docs/designs/feature-canvas-s3.md "Drawing quality"). The fixtures keep each drawing as DATA —
 * the README forbids committing the scenes — so `sceneOf` rebuilds one: each box a rectangle with
 * its name as bound text, each bound link a linked arrow (with its label as bound text when it has
 * one), each unbound arrow an arrow whose ends bind the box whose name is the endpoint text (null
 * for none), and each note free text well away from the boxes. The structural faults the table
 * lists must be found by the checks alone.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pictureGaps, type BoxRef, type PictureGap, type PictureKind, type SceneElement } from "./feature";

interface Fixture {
  boxes: { slug: string; name: string }[];
  links: { from: string; to: string; label: string | null }[];
  unbound_arrows: { from: string | null; to: string | null }[];
  notes: string[];
}

const CASES = join(import.meta.dir, "..", "reviser", "eval", "cases", "plan-feature");

function sceneOf(name: string) {
  const f = JSON.parse(readFileSync(join(CASES, name, "feature.json"), "utf8")) as Fixture;
  const elements: SceneElement[] = [];
  const boxes: BoxRef[] = [];
  const links: string[] = [];
  f.boxes.forEach((b, i) => {
    const id = `box-${b.slug}`;
    elements.push({ id, type: "rectangle", x: i * 300, y: 0, width: 200, height: 100 });
    elements.push({ id: `text-${b.slug}`, type: "text", text: b.name, containerId: id, x: i * 300 + 50, y: 40, width: 100, height: 20 });
    boxes.push({ slug: b.slug, name: b.name, element_id: id });
  });
  const idByName = (n: string | null) => (n === null ? null : `box-${f.boxes.find((b) => b.name === n)!.slug}`);
  f.links.forEach((l, i) => {
    const id = `link-${i}`;
    elements.push({ id, type: "arrow", x: 0, y: 200, width: 10, height: 10, startBinding: { elementId: `box-${l.from}` }, endBinding: { elementId: `box-${l.to}` } });
    if (l.label) elements.push({ id: `${id}-label`, type: "text", text: l.label, containerId: id, x: 0, y: 200, width: 40, height: 20 });
    links.push(id);
  });
  f.unbound_arrows.forEach((a, i) => {
    const s = idByName(a.from), e = idByName(a.to);
    elements.push({ id: `unbound-${i}`, type: "arrow", x: 0, y: 400, width: 10, height: 10, startBinding: s ? { elementId: s } : null, endBinding: e ? { elementId: e } : null });
  });
  f.notes.forEach((n, i) => elements.push({ id: `note-${i}`, type: "text", text: n, containerId: null, x: i * 300, y: 1000, width: 120, height: 20 }));
  return { f, gaps: pictureGaps({ boxes, links }, { elements }) };
}
const ids = (gaps: PictureGap[], kind: PictureKind) => gaps.filter((g) => g.kind === kind).map((g) => g.element_ids[0]);

describe("the S3 drawings (feature-canvas-s3.md, Drawing quality)", () => {
  test("02 codex turn start (HOW-97): the Raise error → Raise error arrow is a self-loop, and not linked", () => {
    const { gaps } = sceneOf("02-codex-turn-start");
    expect(ids(gaps, "arrow-self-loop")).toEqual(["unbound-0"]);
    expect(ids(gaps, "arrow-not-linked")).toEqual(["unbound-0"]);
    const loop = gaps.find((g) => g.kind === "arrow-self-loop")!;
    expect(loop.element_ids).toEqual(["unbound-0", "box-raise-error"]);
    expect(loop.message).toContain('"Raise error"');
    // "Command to codex" and "Reject" are free text beside the arrows (the table's last row)
    expect(ids(gaps, "text-floating")).toEqual(["note-0", "note-1"]);
  });

  test("03 reminders and Slack (HOW-94): six arrows drawn between boxes but not linked, two attached to nothing", () => {
    const { f, gaps } = sceneOf("03-reminders-slack");
    const between = f.unbound_arrows.map((a, i) => ({ a, i })).filter(({ a }) => a.from !== null && a.to !== null).map(({ i }) => `unbound-${i}`);
    expect(between).toHaveLength(6);
    expect(ids(gaps, "arrow-not-linked")).toEqual(between);
    expect(ids(gaps, "arrow-loose-end")).toEqual(["unbound-1", "unbound-2"]);
    // the one bound link is not flagged as unlinked
    expect(gaps.some((g) => g.kind === "arrow-not-linked" && g.element_ids[0] === "link-0")).toBe(false);
    expect(ids(gaps, "arrow-self-loop")).toEqual([]);
  });

  test("01 pending CI (HOW-88): 'Query' and the other note float; no self-loops, no unlinked arrows; its links say nothing", () => {
    const { f, gaps } = sceneOf("01-pending-ci");
    expect(f.notes).toContain("Query");
    expect(ids(gaps, "text-floating")).toEqual(["note-0", "note-1"]);
    expect(gaps.find((g) => g.element_ids[0] === "note-0")!.message).toContain('"Query"');
    expect(ids(gaps, "arrow-self-loop")).toEqual([]);
    expect(ids(gaps, "arrow-not-linked")).toEqual([]);
    expect(ids(gaps, "arrow-no-label")).toEqual(["link-0", "link-1"]);
  });
});
