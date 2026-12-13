import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiTokenPath, ensureApiToken, readApiToken } from "./api-token";

const home = () => mkdtempSync(join(tmpdir(), "howdah-token-"));
const mode = (p: string) => statSync(p).mode & 0o777;

describe("the viewer's write token (HOW-81)", () => {
  test("is created as 32 random bytes of hex, mode 0600, with no temp file left behind", () => {
    const h = home();
    expect(readApiToken(h)).toBeNull();
    const token = ensureApiToken(h);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(mode(apiTokenPath(h))).toBe(0o600);
    expect(readFileSync(apiTokenPath(h), "utf8").trim()).toBe(token);
    expect(readApiToken(h)).toBe(token);
    expect(readdirSync(h)).toEqual(["api-token"]);
    expect(ensureApiToken(home())).not.toBe(token);
  });

  test("is reused across starts, so a served viewer keeps writing after a restart", () => {
    const h = home();
    const first = ensureApiToken(h);
    expect(ensureApiToken(h)).toBe(first);
  });

  test("a corrupt or empty file is replaced", () => {
    for (const junk of ["", "not-a-token\n", "A".repeat(64), "a".repeat(63)]) {
      const h = home();
      writeFileSync(apiTokenPath(h), junk, { mode: 0o600 });
      expect(readApiToken(h)).toBeNull();
      const token = ensureApiToken(h);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(readApiToken(h)).toBe(token);
    }
  });

  test("a valid token whose mode drifted is tightened back to 0600", () => {
    const h = home();
    const token = ensureApiToken(h);
    chmodSync(apiTokenPath(h), 0o644);
    expect(ensureApiToken(h)).toBe(token);
    expect(mode(apiTokenPath(h))).toBe(0o600);
    expect(existsSync(apiTokenPath(h))).toBe(true);
  });
});
