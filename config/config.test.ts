/**
 * HOW-12: the verify command is per REPO workspace, looked up by the path a run knows its repo
 * by, and a blank one reads as unset — never as a script that runs as a no-op and passes.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnvFor, codexSandboxFor, defaultBranchFor, loadConfig, packageCheckFor, saveConfig, setPackageCheck, setSetupCommand, setupCommandFor, setVerifyCommand, setTracker, trackerFor, verifyCommandFor, type HowdahConfig } from "./config";

const config = (): HowdahConfig => ({
  repos: {
    api: { path: "/code/api", verifyCommand: "bun test" },
    web: { path: "/code/web" },
    blank: { path: "/code/blank", verifyCommand: "   " },
  },
  folders: { notes: { path: "/code/notes" } },
});

describe("verifyCommandFor", () => {
  test("matches by repo path", () => {
    expect(verifyCommandFor(config(), "/code/api")).toBe("bun test");
  });

  test("undefined for a repo with none, an unregistered path, a Plain folder and a blank command", () => {
    expect(verifyCommandFor(config(), "/code/web")).toBeUndefined();
    expect(verifyCommandFor(config(), "/elsewhere")).toBeUndefined();
    expect(verifyCommandFor(config(), "/code/notes")).toBeUndefined();
    expect(verifyCommandFor(config(), "/code/blank")).toBeUndefined();
  });

  test("survives a round trip through config.json", () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-cfg-verify-"));
    saveConfig(config(), base);
    expect(verifyCommandFor(loadConfig(base), "/code/api")).toBe("bun test");
  });
});

describe("setVerifyCommand", () => {
  test("sets (trimmed) and clears", () => {
    const c = config();
    setVerifyCommand(c, "web", "  ./gradlew test ");
    expect(c.repos.web?.verifyCommand).toBe("./gradlew test");
    setVerifyCommand(c, "api", undefined);
    expect("verifyCommand" in c.repos.api!).toBe(false);
    setVerifyCommand(c, "web", "  ");
    expect("verifyCommand" in c.repos.web!).toBe(false);
  });

  test("refuses a Plain folder and an unknown name, in words", () => {
    expect(() => setVerifyCommand(config(), "notes", "x")).toThrow(/Plain folder/);
    expect(() => setVerifyCommand(config(), "ghost", "x")).toThrow(/unknown repo workspace "ghost"/);
  });
});

describe("HOW-57: packageCheckFor / setPackageCheck / defaultBranchFor", () => {
  const cfg = (): HowdahConfig => ({
    repos: {
      api: { path: "/code/api", packageCheck: "npm view @acme/api-client", defaultBranch: "develop" },
      web: { path: "/code/web", packageCheck: "  ", defaultBranch: " " },
    },
    folders: { notes: { path: "/code/notes" } },
  });

  test("matches by repo path; blank, unregistered and Plain folders read as unset", () => {
    expect(packageCheckFor(cfg(), "/code/api")).toBe("npm view @acme/api-client");
    expect(packageCheckFor(cfg(), "/code/web")).toBeUndefined();
    expect(packageCheckFor(cfg(), "/code/notes")).toBeUndefined();
    expect(packageCheckFor(cfg(), "/elsewhere")).toBeUndefined();
    expect(defaultBranchFor(cfg(), "/code/api")).toBe("develop");
    expect(defaultBranchFor(cfg(), "/code/web")).toBeUndefined();
  });

  test("set (trimmed), clear, and refuse a Plain folder or an unknown name", () => {
    const c = cfg();
    setPackageCheck(c, "web", "  true  ");
    expect(c.repos.web!.packageCheck).toBe("true");
    setPackageCheck(c, "web", undefined);
    expect("packageCheck" in c.repos.web!).toBe(false);
    expect(() => setPackageCheck(c, "notes", "x")).toThrow("Plain folder");
    expect(() => setPackageCheck(c, "nope", "x")).toThrow('unknown repo workspace "nope"');
  });
});

describe("HOW-80: agentEnvFor / codexSandboxFor", () => {
  const cfg = (): HowdahConfig => ({
    repos: { api: { path: "/code/api", agentEnv: ["FOO", "AWS_*", "  "], codexSandbox: "danger-full-access" }, web: { path: "/code/web" } },
    folders: { notes: { path: "/code/notes", agentEnv: ["NOTES_KEY"] } },
  });

  test("matches by path over repos and plain folders; blank entries are dropped", () => {
    expect(agentEnvFor(cfg(), "/code/api")).toEqual(["FOO", "AWS_*"]);
    expect(agentEnvFor(cfg(), "/code/notes")).toEqual(["NOTES_KEY"]);
    expect(agentEnvFor(cfg(), "/code/web")).toEqual([]);
    expect(agentEnvFor(cfg(), "/elsewhere")).toEqual([]);
  });

  test("codex full access is an explicit per-workspace opt-in", () => {
    expect(codexSandboxFor(cfg(), "/code/api")).toBe("danger-full-access");
    expect(codexSandboxFor(cfg(), "/code/web")).toBeUndefined();
    expect(codexSandboxFor(cfg(), "/code/notes")).toBeUndefined();
  });

  test("survives a round trip through config.json", () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-cfg-env-"));
    saveConfig(cfg(), base);
    expect(agentEnvFor(loadConfig(base), "/code/api")).toEqual(["FOO", "AWS_*"]);
    expect(codexSandboxFor(loadConfig(base), "/code/api")).toBe("danger-full-access");
  });
});

describe("HOW-15: setupCommandFor / setSetupCommand", () => {
  const cfg = (): HowdahConfig => ({
    repos: {
      api: { path: "/code/api", setupCommand: "bun install" },
      web: { path: "/code/web" },
      blank: { path: "/code/blank", setupCommand: "   " },
    },
    folders: { notes: { path: "/code/notes" } },
  });

  test("matches by repo path; blank, unregistered and Plain folders read as unset", () => {
    expect(setupCommandFor(cfg(), "/code/api")).toBe("bun install");
    expect(setupCommandFor(cfg(), "/code/web")).toBeUndefined();
    expect(setupCommandFor(cfg(), "/code/blank")).toBeUndefined();
    expect(setupCommandFor(cfg(), "/code/notes")).toBeUndefined();
    expect(setupCommandFor(cfg(), "/elsewhere")).toBeUndefined();
  });

  test("sets (trimmed), clears, and survives config.json", () => {
    const c = cfg();
    setSetupCommand(c, "web", "  npm ci ");
    expect(c.repos.web?.setupCommand).toBe("npm ci");
    setSetupCommand(c, "api", undefined);
    expect("setupCommand" in c.repos.api!).toBe(false);
    setSetupCommand(c, "web", " ");
    expect("setupCommand" in c.repos.web!).toBe(false);
    setSetupCommand(c, "api", "bun install");
    const base = mkdtempSync(join(tmpdir(), "howdah-cfg-setup-"));
    saveConfig(c, base);
    expect(setupCommandFor(loadConfig(base), "/code/api")).toBe("bun install");
  });

  test("refuses a Plain folder and an unknown name, in words", () => {
    expect(() => setSetupCommand(cfg(), "notes", "x")).toThrow(/Plain folder — it has no worktree to set up/);
    expect(() => setSetupCommand(cfg(), "ghost", "x")).toThrow(/unknown repo workspace "ghost"/);
  });
});

describe("HOW-143: trackerFor / setTracker", () => {
  const cfg = (): HowdahConfig => ({
    repos: {
      old: { path: "/code/old" },
      fresh: { path: "/code/fresh", tracker: "none" },
      gh: { path: "/code/gh", tracker: "github" },
      odd: { path: "/code/odd", tracker: "jira" as never },
    },
    folders: { notes: { path: "/code/notes" } },
  });

  test("a workspace with no setting is linear — what it was before the setting existed", () => {
    expect(trackerFor(cfg(), "/code/old")).toBe("linear");
    expect(trackerFor(cfg(), "/code/fresh")).toBe("none");
    expect(trackerFor(cfg(), "/code/gh")).toBe("github");
    // an unreadable value and a path nobody registered fall back the same way
    expect(trackerFor(cfg(), "/code/odd")).toBe("linear");
    expect(trackerFor(cfg(), "/code/elsewhere")).toBe("linear");
    expect(trackerFor(cfg(), "/code/notes")).toBe("linear");
  });

  test("sets one of the three, survives config.json, and refuses anything else in words", () => {
    const c = cfg();
    setTracker(c, "old", "github");
    expect(c.repos.old?.tracker).toBe("github");
    const base = mkdtempSync(join(tmpdir(), "howdah-cfg-tracker-"));
    saveConfig(c, base);
    expect(trackerFor(loadConfig(base), "/code/old")).toBe("github");
    expect(() => setTracker(c, "old", "jira")).toThrow('unknown tracker "jira" — it is one of linear, github, none');
    expect(() => setTracker(c, "notes", "github")).toThrow("only a repo workspace has an issue tracker");
    expect(() => setTracker(c, "nope", "github")).toThrow('unknown repo workspace "nope"');
  });
});
