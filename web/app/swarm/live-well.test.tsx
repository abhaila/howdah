import { describe, expect, test } from "bun:test";
import { anyLive } from "./live-well";

describe("the live well draws only while something is live", () => {
  test("a run with no ending is live", () => {
    expect(anyLive([{ ending: "merged" }, { ending: null }])).toBe(true);
  });
  test("a board of finished runs has nothing moving, so no well", () => {
    expect(anyLive([{ ending: "merged" }, { ending: "failed" }])).toBe(false);
    expect(anyLive([])).toBe(false);
  });
});
