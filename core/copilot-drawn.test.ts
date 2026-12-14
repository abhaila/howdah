/**
 * HOW-131 (CP-7): the drawn part of an answer is a description of what changed between two
 * scenes — what the picture means, never where things sit.
 */
import { describe, expect, test } from "bun:test";
import { describeSceneChange, DRAWN_MAX_CLAUSES } from "./copilot-drawn";
import type { SceneElement } from "./feature";

const box = (id: string, name?: string, extra: Partial<SceneElement> = {}): SceneElement[] => [
  { id, type: "rectangle", x: 0, y: 0, width: 200, height: 100, ...extra },
  ...(name ? [{ id: `t-${id}`, type: "text", text: name, containerId: id } as SceneElement] : []),
];
const arrow = (id: string, from: string | null, to: string | null, label?: string): SceneElement[] => [
  { id, type: "arrow", startBinding: from ? { elementId: from } : null, endBinding: to ? { elementId: to } : null },
  ...(label ? [{ id: `t-${id}`, type: "text", text: label, containerId: id } as SceneElement] : []),
];
const state = { boxes: [{ slug: "notifications-centre", name: "Notifications centre", element_id: "nc" }] };
const base = [...box("nc", "Notifications")];
const diff = (before: SceneElement[], after: SceneElement[]) => describeSceneChange({ elements: before }, { elements: after }, state);

describe("describeSceneChange (CP-7)", () => {
  test("the design's example: an added box and an added, labelled arrow — a bound box goes by its bound name", () => {
    expect(diff(base, [...base, ...box("rq", "Retry queue"), ...arrow("a1", "nc", "rq", "unacknowledged after 5 min")]))
      .toBe("added box Retry queue; added arrow Notifications centre → Retry queue labelled 'unacknowledged after 5 min'");
  });

  test("a move, a resize or a restyle is not a change", () => {
    expect(diff(base, box("nc", "Notifications", { x: 400, y: 90, width: 320, strokeColor: "#000" }))).toBe("");
    expect(diff(base, base)).toBe("");
    expect(describeSceneChange(null, null, state)).toBe("");
  });

  test("removed and renamed shapes; an unnamed shape is named by its kind", () => {
    const before = [...base, ...box("b", "Slack"), { id: "e", type: "ellipse" } as SceneElement];
    expect(diff(before, [...base, ...box("b", "Slack message")])).toBe("renamed box Slack to Slack message; removed box an unnamed ellipse");
    expect(diff(before, base)).toBe("removed box Slack; removed box an unnamed ellipse");
  });

  test("arrows: removed, re-attached, labelled and unlabelled; a loose end is 'nothing'", () => {
    const b = [...base, ...box("b", "Slack")];
    expect(diff([...b, ...arrow("a", "nc", "b")], b)).toBe("removed arrow Notifications centre → Slack");
    expect(diff([...b, ...arrow("a", "nc", null)], [...b, ...arrow("a", "nc", "b")])).toBe("moved an arrow from Notifications centre → nothing to Notifications centre → Slack");
    expect(diff([...b, ...arrow("a", "nc", "b")], [...b, ...arrow("a", "nc", "b", "urgent only")])).toBe("labelled the arrow Notifications centre → Slack 'urgent only'");
    expect(diff([...b, ...arrow("a", "nc", "b", "urgent only")], [...b, ...arrow("a", "nc", "b")])).toBe("removed the label from the arrow Notifications centre → Slack");
  });

  test("free text is a note; a shape's own text is never listed apart from it", () => {
    const note = (text: string): SceneElement => ({ id: "n", type: "text", text });
    expect(diff(base, [...base, note("retry  three\ntimes")])).toBe("added the note 'retry three times'");
    expect(diff([...base, note("a")], [...base, note("b")])).toBe("changed the note 'a' to 'b'");
    expect(diff([...base, note("a")], base)).toBe("removed the note 'a'");
    expect(diff(base, [...base, ...box("b", "Slack")])).toBe("added box Slack");
  });

  test("a deleted element is gone; long labels are clipped; a long list is capped and counted", () => {
    expect(diff([...base, ...box("b", "Slack")], [...base, { id: "b", type: "rectangle", isDeleted: true }])).toBe("removed box Slack");
    expect(diff(base, [...base, ...box("b", "x".repeat(200))])).toHaveLength("added box ".length + 80);
    const many = Array.from({ length: DRAWN_MAX_CLAUSES + 3 }, (_, i) => box(`m${i}`, `Box ${i}`)).flat();
    const out = diff(base, [...base, ...many]);
    expect(out.split("; ")).toHaveLength(DRAWN_MAX_CLAUSES + 1);
    expect(out.endsWith("; and 3 more changes")).toBe(true);
  });
});
