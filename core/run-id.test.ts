import { expect, test } from "bun:test";
import { newRunId, randomSuffix } from "./run-id";

const T = Date.UTC(2026, 11, 13, 12);

test("HOW-120: two ids for one graph in the same millisecond differ", () => {
  expect(newRunId("write-doc", T)).not.toBe(newRunId("write-doc", T));
});

test("HOW-120: the id is <graph>-<base36 time>-<5 base36 chars>", () => {
  const id = newRunId("write-doc", T);
  expect(id).toMatch(new RegExp(`^write-doc-${T.toString(36)}-[a-z0-9]{5}$`));
});

test("HOW-120: 1000 ids in one millisecond are all distinct", () => {
  const ids = new Set(Array.from({ length: 1000 }, () => newRunId("g", T)));
  expect(ids.size).toBe(1000);
});

test("an injected suffix is used verbatim", () => {
  expect(newRunId("quick-task", 36, () => "abcde")).toBe("quick-task-10-abcde");
});

test("randomSuffix is five path-safe characters", () => {
  for (let i = 0; i < 100; i++) expect(randomSuffix()).toMatch(/^[a-z0-9]{5}$/);
});
