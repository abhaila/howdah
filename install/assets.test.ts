/**
 * HOW-141: the asset pack and the one module that owns every repo-relative path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetCacheDir, assetRoot, buildInfo, internalCommand, isInstalled, mapWorkerEntry, packageDir, selfCommand, setInstallForTest, sourceRoot, versionLine,
} from "./assets";
import { COMPLETE_MARKER, readPack, unpackTo, writePack } from "./pack";

const CHECKOUT = join(import.meta.dir, "..");
const bytes = (s: string) => new TextEncoder().encode(s);
const sample = () => writePack([
  { path: "prompts/a.md", bytes: bytes("alpha") },
  { path: "web/public/fonts/x.woff2", bytes: new Uint8Array([0, 1, 2, 255]) },
  { path: "empty.txt", bytes: new Uint8Array() },
]);

afterEach(() => setInstallForTest(undefined));

describe("the asset pack", () => {
  test("round-trips paths and bytes", () => {
    const entries = readPack(sample());
    expect(entries.map((e) => e.path)).toEqual(["prompts/a.md", "web/public/fonts/x.woff2", "empty.txt"]);
    expect(new TextDecoder().decode(entries[0]!.bytes)).toBe("alpha");
    expect([...entries[1]!.bytes]).toEqual([0, 1, 2, 255]);
    expect(entries[2]!.bytes.byteLength).toBe(0);
  });

  test("refuses a path that could leave the destination", () => {
    for (const path of ["../x", "/etc/x", "a/../../x", "a//b", "a\\b", ""]) {
      expect(() => writePack([{ path, bytes: bytes("x") }])).toThrow(/unsafe path/);
    }
  });

  test("unpacks once: the second call reads nothing and writes nothing", () => {
    const dest = join(mkdtempSync(join(tmpdir(), "howdah-pack-")), "build-1");
    expect(unpackTo(dest, sample)).toBe(true);
    expect(readFileSync(join(dest, "prompts", "a.md"), "utf8")).toBe("alpha");
    expect(existsSync(join(dest, COMPLETE_MARKER))).toBe(true);
    expect(unpackTo(dest, () => { throw new Error("the pack was read again"); })).toBe(false);
    // no temp sibling is left behind
    expect(readdirSync(join(dest, ".."))).toEqual(["build-1"]);
  });

  test("replaces a tree with no completion marker instead of trusting it", () => {
    const dest = join(mkdtempSync(join(tmpdir(), "howdah-pack-")), "build-1");
    unpackTo(dest, sample);
    rmSync(join(dest, COMPLETE_MARKER));
    writeFileSync(join(dest, "prompts", "a.md"), "damaged");
    expect(unpackTo(dest, sample)).toBe(true);
    expect(readFileSync(join(dest, "prompts", "a.md"), "utf8")).toBe("alpha");
  });

  test("processes unpacking the same build at once all end with one complete tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-pack-"));
    const packFile = join(dir, "assets.pack");
    writeFileSync(packFile, sample());
    const dest = join(dir, "out", "build-1");
    const script = `
      import { readFileSync } from "node:fs";
      import { unpackTo } from ${JSON.stringify(join(import.meta.dir, "pack.ts"))};
      unpackTo(${JSON.stringify(dest)}, () => new Uint8Array(readFileSync(${JSON.stringify(packFile)})));
    `;
    const procs = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    expect(readFileSync(join(dest, "prompts", "a.md"), "utf8")).toBe("alpha");
    expect(readdirSync(join(dir, "out"))).toEqual(["build-1"]);
  });
});

describe("a checkout", () => {
  test("reads from the repository and starts itself with bun", () => {
    expect(isInstalled()).toBe(false);
    expect(assetRoot()).toBe(CHECKOUT);
    expect(sourceRoot("Anything")).toBe(CHECKOUT);
    expect(selfCommand(["resume", "r1"])).toEqual(["bun", join(CHECKOUT, "cli", "main.ts"), "resume", "r1"]);
    expect(internalCommand("map-cli", ["x"])).toEqual([process.execPath, join(CHECKOUT, "map", "cli.ts"), "x"]);
    expect(internalCommand("diagnostics-hook")).toEqual([process.execPath, join(CHECKOUT, "engine", "hooks", "diagnostics.ts")]);
    expect(internalCommand("qa-browser-mcp")).toEqual([process.execPath, join(CHECKOUT, "engine", "executors", "qa-browser-mcp.ts")]);
    expect(mapWorkerEntry()).toMatch(/^file:\/\/.*\/map\/worker\.ts$/);
    expect(packageDir("web-tree-sitter")).toBe(join(CHECKOUT, "node_modules", "web-tree-sitter"));
    expect(packageDir("no-such-package-anywhere")).toBeNull();
  });

  test("the version line names package.json's version and a commit", () => {
    const pkg = JSON.parse(readFileSync(join(CHECKOUT, "package.json"), "utf8")) as { version: string };
    expect(buildInfo().version).toBe(pkg.version);
    expect(versionLine()).toMatch(/^howdah \d+\.\d+\.\d+\S* \((dev|[0-9a-f]{4,40})\)$/);
  });
});

describe("the installed binary", () => {
  const install = () => {
    const root = mkdtempSync(join(tmpdir(), "howdah-installed-"));
    setInstallForTest({ root, exec: "/opt/bin/howdah", build: { version: "1.2.3", commit: "abc1234" } });
    return root;
  };

  test("reads from the unpacked assets and starts itself as the binary", () => {
    const root = install();
    expect(isInstalled()).toBe(true);
    expect(assetRoot()).toBe(root);
    expect(selfCommand(["resume", "r1"])).toEqual(["/opt/bin/howdah", "resume", "r1"]);
    expect(internalCommand("map-cli", ["x"])).toEqual(["/opt/bin/howdah", "__internal", "map-cli", "x"]);
    expect(internalCommand("diagnostics-hook")).toEqual(["/opt/bin/howdah", "__internal", "diagnostics-hook"]);
    expect(mapWorkerEntry()).toBe("./map/worker.ts");
    expect(versionLine()).toBe("howdah 1.2.3 (abc1234)");
  });

  test("sourceRoot refuses, in one sentence that names what was asked for", () => {
    install();
    expect(() => sourceRoot("Scaffolding a .ts graph")).toThrow(/^Scaffolding a \.ts graph needs a source checkout of Howdah, and this is the installed binary/);
  });

  test("a package's files are found only in the unpacked assets", () => {
    const root = install();
    expect(packageDir("web-tree-sitter")).toBeNull(); // never the checkout's node_modules
    const dir = join(root, "node_modules", "web-tree-sitter");
    unpackTo(join(root, "x"), sample); // unrelated tree: still not found
    expect(packageDir("web-tree-sitter")).toBeNull();
    Bun.spawnSync(["mkdir", "-p", dir]);
    writeFileSync(join(dir, "package.json"), "{}");
    expect(packageDir("web-tree-sitter")).toBe(dir);
  });

  test("a .ts graph, new-graph and the prompt store's default follow the install", async () => {
    const root = install();
    const { PromptStore } = await import("../prompts/store");
    expect(new PromptStore().dir).toBe(join(root, "prompts"));
    const { newGraph } = await import("../cli/new-graph");
    const home = mkdtempSync(join(tmpdir(), "howdah-home-"));
    await expect(newGraph("my-graph", "custom", home)).rejects.toThrow(/needs a source checkout/);
    expect(existsSync(join(home, "graphs", "my-graph.ts"))).toBe(false);
    const { loadLocalGraphs, localGraphsDir } = await import("../graphs/local");
    Bun.spawnSync(["mkdir", "-p", localGraphsDir(home)]);
    writeFileSync(join(localGraphsDir(home), "mine.ts"), "export const x = 1;\n");
    const loaded = await loadLocalGraphs(home, root);
    expect(Object.keys(loaded.graphs)).toEqual([]);
    expect(loaded.problems).toHaveLength(1);
    expect(loaded.problems[0]!.error).toMatch(/A graph written as a \.ts module needs a source checkout/);
  });
});

describe("where unpacked builds live", () => {
  test("HOWDAH_ASSETS_DIR wins; else the platform's cache directory", () => {
    expect(assetCacheDir({ HOWDAH_ASSETS_DIR: "/x/y", HOME: "/h" }, "darwin")).toBe("/x/y");
    expect(assetCacheDir({ HOME: "/h" }, "darwin")).toBe("/h/Library/Caches/howdah");
    expect(assetCacheDir({ HOME: "/h" }, "linux")).toBe("/h/.cache/howdah");
    expect(assetCacheDir({ HOME: "/h", XDG_CACHE_HOME: "/c" }, "linux")).toBe("/c/howdah");
  });
});
