/**
 * HOW-141: the two install paths' moving parts — the rendered Homebrew formula, and the npm
 * launcher that `bunx howdah` runs (platform → asset, sha256 before anything is executed,
 * arguments and exit code passed through). The launcher is exercised against a local file
 * server with a stand-in "binary"; the real downloads exist only after a release.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TARGETS, hostTarget, packedPaths, type Target } from "./build";
import { parseChecksums, renderFormula, tarballName } from "./formula";
import { caskArgs, renderCask } from "./cask";
import { stagePackage } from "./npm/stage";
import { cacheDir, ensureBinary, readPackage, targetFor } from "./npm/lib/launcher.mjs";

const sums = Object.fromEntries(TARGETS.map((t, i) => [t, String(i + 1).repeat(64)])) as Record<Target, string>;
const checksumsTxt = TARGETS.map((t) => `${sums[t]}  ${tarballName(t)}`).join("\n") + "\n";

describe("the Homebrew formula", () => {
  test("names each platform's tarball of that release with its sha256", () => {
    const rb = renderFormula({ version: "1.2.3", checksums: parseChecksums(checksumsTxt) });
    expect(rb).toContain("class Howdah < Formula");
    expect(rb).toContain('version "1.2.3"');
    for (const t of TARGETS) {
      expect(rb).toContain(`url "https://github.com/abhaila/howdah/releases/download/v1.2.3/howdah-${t}.tar.gz"\n`);
      expect(rb).toContain(`sha256 "${sums[t]}"`);
    }
    expect(rb).toContain('bin.install "howdah"');
    expect(rb).toContain('shell_output("#{bin}/howdah --version")');
    // arm and intel are each under the right OS
    expect(rb.indexOf("on_macos")).toBeLessThan(rb.indexOf("howdah-darwin-arm64"));
    expect(rb.indexOf("howdah-darwin-x64")).toBeLessThan(rb.indexOf("on_linux"));
    expect(rb.indexOf("on_linux")).toBeLessThan(rb.indexOf("howdah-linux-x64"));
  });

  test("a release missing a platform, or a bad version, is refused", () => {
    expect(() => parseChecksums(`${sums["linux-x64"]}  howdah-linux-x64.tar.gz\n`)).toThrow(/missing howdah-darwin-arm64\.tar\.gz, howdah-darwin-x64\.tar\.gz/);
    expect(() => renderFormula({ version: "v1", checksums: sums })).toThrow(/not a version/);
  });
});

describe("the Homebrew cask (HOW-162)", () => {
  const sha = "a".repeat(64);
  test("names the release's DMG by version, with its sha256, for arm64 on Sonoma or later", () => {
    const rb = renderCask({ version: "1.2.3", sha256: sha });
    expect(rb).toContain('cask "howdah-app" do');
    expect(rb).toContain('version "1.2.3"');
    expect(rb).toContain(`sha256 "${sha}"`);
    expect(rb).toContain('url "https://github.com/abhaila/howdah/releases/download/v#{version}/HowdahBar-#{version}.dmg"');
    expect(rb).toContain('app "HowdahBar.app"');
    expect(rb).toContain('depends_on macos: ">= :sonoma"');
    expect(rb).toContain("depends_on arch: :arm64");
    // the caveats say it is unsigned and how the server agent is removed; zap removes the plist
    expect(rb).toContain("right-click → Open");
    expect(rb).toContain("launchctl bootout gui/$(id -u)/dev.howdah.server");
    expect(rb).toContain('"~/Library/LaunchAgents/dev.howdah.server.plist",');
    expect(renderCask({ version: "1.2.3", sha256: sha, repo: "o/r" })).toContain("https://github.com/o/r/releases/download/");
  });

  test("a bad version or sha256 is refused", () => {
    expect(() => renderCask({ version: "v1", sha256: sha })).toThrow(/not a version/);
    expect(() => renderCask({ version: "1.2.3", sha256: "abc" })).toThrow(/not a sha256/);
  });

  test("the sha256 is the DMG's own, and the DMG must be the version's", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-cask-"));
    const dmg = join(dir, "HowdahBar-1.2.3.dmg");
    writeFileSync(dmg, "not really a disk image");
    const args = caskArgs(["--version", "1.2.3", "--dmg", dmg]);
    expect(args.sha256).toBe(createHash("sha256").update("not really a disk image").digest("hex"));
    expect(() => caskArgs(["--version", "1.2.4", "--dmg", dmg])).toThrow(/is not HowdahBar-1\.2\.4\.dmg/);
    expect(() => caskArgs(["--dmg", dmg])).toThrow(/--version/);
  });
});

describe("the build's inputs", () => {
  test("the pack list carries prompts, the public directory, the queries and every grammar", () => {
    const paths = packedPaths();
    for (const p of [
      "prompts/quick-task.work.md", "web/public/index.html", "web/public/tokens.css", "map/queries/fetch.scm", "map/facts.ts",
      "node_modules/web-tree-sitter/package.json", "node_modules/web-tree-sitter/tree-sitter.wasm",
      "node_modules/tree-sitter-java/tree-sitter-java.wasm", "node_modules/tree-sitter-typescript/tree-sitter-typescript.wasm",
      "node_modules/tree-sitter-typescript/tree-sitter-tsx.wasm", "node_modules/@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm",
    ]) expect([p, paths.includes(p)]).toEqual([p, true]);
    expect(paths.some((p) => p.endsWith(".test.ts") || p.includes("/fixtures/"))).toBe(false);
    expect(new Set(paths).size).toBe(paths.length);
  });

  test("the map's versioned sources in the pack are the ones map/version.ts hashes", async () => {
    const { VERSIONED_SOURCES } = await import("../map/version");
    const packed = packedPaths().filter((p) => /^map\/[^/]+\.ts$/.test(p)).map((p) => p.slice(4)).sort();
    expect(packed).toEqual([...VERSIONED_SOURCES].sort());
  });

  test("the host target is one of the three, and anything else is refused by name", () => {
    expect(hostTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(hostTarget("linux", "x64")).toBe("linux-x64");
    expect(() => hostTarget("win32", "x64")).toThrow(/no howdah build for win32-x64/);
  });
});

describe("the npm launcher", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir = "";
  let sha = "";
  const target = "linux-x64";
  const asset = tarballName(target);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "howdah-npm-"));
    // a stand-in binary: prints its arguments, exits 7
    mkdirSync(join(dir, "payload"));
    writeFileSync(join(dir, "payload", "howdah"), '#!/bin/sh\necho "ran: $*"\nexit 7\n');
    chmodSync(join(dir, "payload", "howdah"), 0o755);
    mkdirSync(join(dir, "served"));
    const tar = Bun.spawnSync(["tar", "-czf", join(dir, "served", asset), "-C", join(dir, "payload"), "howdah"]);
    expect(tar.exitCode).toBe(0);
    sha = createHash("sha256").update(readFileSync(join(dir, "served", asset))).digest("hex");
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const file = Bun.file(join(dir, "served", new URL(req.url).pathname.slice(1)));
        return file.exists().then((ok) => (ok ? new Response(file) : new Response("no", { status: 404 })));
      },
    });
  });
  afterAll(() => server.stop(true));

  const env = () => ({ HOWDAH_RELEASE_BASE: `http://127.0.0.1:${server.port}`, HOME: dir, PATH: process.env.PATH });

  test("maps a platform to its release asset and refuses one with no binary", () => {
    expect(targetFor("darwin", "arm64")).toBe("darwin-arm64");
    expect(targetFor("darwin", "x64")).toBe("darwin-x64");
    expect(targetFor("linux", "x64")).toBe("linux-x64");
    expect(() => targetFor("win32", "x64")).toThrow(/no howdah binary for win32 x64 — supported: darwin-arm64, darwin-x64, linux-x64/);
    expect(cacheDir({ HOME: "/h" }, "darwin")).toBe("/h/Library/Caches/howdah/bin");
    expect(cacheDir({ HOME: "/h", XDG_CACHE_HOME: "/c" }, "linux")).toBe("/c/howdah/bin");
    expect(cacheDir({ HOWDAH_BIN_CACHE: "/x" }, "linux")).toBe("/x");
  });

  test("downloads once, checks the sha256, and leaves a runnable binary in the cache", async () => {
    const cache = join(dir, "cache-ok");
    const lines: string[] = [];
    const opts = { env: env(), package: { version: "1.2.3", checksums: { [asset]: sha } }, target, cache, log: (l: string) => lines.push(l) };
    const bin = await ensureBinary(opts);
    expect(bin).toBe(join(cache, "1.2.3-linux-x64", "howdah"));
    expect(lines).toEqual([`howdah: downloading http://127.0.0.1:${server.port}/${asset}`]);
    expect(readdirSync(cache)).toEqual(["1.2.3-linux-x64"]); // no temp sibling left
    const r = Bun.spawnSync([bin, "run", "quick-task"], { stdout: "pipe" });
    expect(new TextDecoder().decode(r.stdout)).toBe("ran: run quick-task\n");
    expect(r.exitCode).toBe(7);
    // the second use downloads nothing
    expect(await ensureBinary(opts)).toBe(bin);
    expect(lines).toHaveLength(1);
  });

  test("a tarball that does not match its published sha256 is never unpacked or run", async () => {
    const cache = join(dir, "cache-bad");
    await expect(ensureBinary({ env: env(), package: { version: "1.2.3", checksums: { [asset]: "0".repeat(64) } }, target, cache, log: () => {} }))
      .rejects.toThrow(/does not match its published sha256 .* refusing to run it/);
    expect(existsSync(cache)).toBe(false);
  });

  test("a copy with no checksum downloads nothing; a missing asset says so", async () => {
    const lines: string[] = [];
    await expect(ensureBinary({ env: env(), package: { version: "1.2.3", checksums: {} }, target, cache: join(dir, "c3"), log: (l: string) => lines.push(l) }))
      .rejects.toThrow(/no checksum for howdah-linux-x64\.tar\.gz, so nothing was downloaded/);
    expect(lines).toEqual([]);
    await expect(ensureBinary({ env: env(), package: { version: "1.2.3", checksums: { "howdah-darwin-x64.tar.gz": sha } }, target: "darwin-x64", cache: join(dir, "c4"), log: () => {} }))
      .rejects.toThrow(/could not download .*howdah-darwin-x64\.tar\.gz \(HTTP 404\)/);
  });

  test("the bin passes arguments and the exit code through", async () => {
    const staged = join(dir, "staged");
    stagePackage({ out: staged, version: "1.2.3", checksums: { ...sums, [hostTarget()]: sha } });
    expect(readPackage(staged)).toEqual({ version: "1.2.3", checksums: { ...Object.fromEntries(TARGETS.map((t) => [tarballName(t), sums[t]])), [tarballName(hostTarget())]: sha } });
    // the stand-in is served under the host's asset name, so the staged launcher runs it here
    writeFileSync(join(dir, "served", tarballName(hostTarget())), readFileSync(join(dir, "served", asset)));
    // async: the file server is in THIS process, and a sync spawn would stop it answering
    const r = Bun.spawn([process.execPath, join(staged, "bin", "howdah.mjs"), "doctor", "--x"], {
      env: { ...env(), HOWDAH_BIN_CACHE: join(dir, "cache-bin") } as Record<string, string>, stdout: "pipe", stderr: "pipe",
    });
    expect(await new Response(r.stdout).text()).toBe("ran: doctor --x\n");
    expect(await r.exited).toBe(7);
  });

  test("the template in the repository carries no checksums and so runs nothing", () => {
    const pkg = readPackage();
    expect(pkg.checksums).toEqual({});
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "npm", "package.json"), "utf8")) as { name: string; bin: Record<string, string>; scripts?: unknown; dependencies?: unknown };
    expect(manifest.name).toBe("howdah");
    expect(manifest.bin).toEqual({ howdah: "bin/howdah.mjs" });
    expect(manifest.scripts).toBeUndefined(); // no install script: bun would not run one
    expect(manifest.dependencies).toBeUndefined();
  });
});
