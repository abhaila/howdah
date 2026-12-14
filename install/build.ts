#!/usr/bin/env bun
/**
 * Build the installable `howdah` binary — HOW-141.
 *
 *   bun install/build.ts [--target host|all|<os>-<arch>]... [--out dist]
 *
 * Three steps, in this order because each feeds the next:
 *
 *   1. `buildApp()` bundles the viewer into web/public, exactly as `bun run web` does. Whatever
 *      lands there is packed, so a new bundle (a panel, a canvas chunk) is carried with no
 *      change here.
 *   2. The asset pack (install/pack.ts) is written to install/.build/assets.pack: everything
 *      an installed binary reads at run time, under its repo-relative path. `PACKED` below is
 *      the whole list, and install/binary.test.ts proves it from an empty directory.
 *   3. `bun build --compile` per target, entry install/entry.ts plus the map's parse worker as
 *      a second entrypoint, with the version, commit and build id passed as `--define`
 *      (install/assets.ts reads them; the build id names the unpack directory, so it covers
 *      the pack's bytes). Each binary is ad-hoc signed on macOS, packed as
 *      `howdah-<os>-<arch>.tar.gz` with the licence files, and listed in `checksums.txt`.
 *
 * `bun-plugin-tailwind` is external: only `buildApp` imports it, and the binary never bundles
 * the app (`howdah web` serves the packed one).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { writePack, type PackEntry } from "./pack";

const ROOT = join(import.meta.dir, "..");

export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64"] as const;
export type Target = (typeof TARGETS)[number];

/** the files of an npm package the map reads at run time: its version and its grammars */
const GRAMMAR_PACKAGES = ["web-tree-sitter", "tree-sitter-java", "tree-sitter-typescript", "@tree-sitter-grammars/tree-sitter-kotlin"];
/** map/version.ts hashes these; the pack carries the same bytes so the hash is the checkout's */
const MAP_SOURCES = ["facts.ts", "ast.ts", "adapters.ts", "keys.ts", "types.ts", "util.ts"];

function walk(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    if (name === ".DS_Store") continue;
    const path = rel ? `${rel}/${name}` : name;
    if (statSync(join(dir, path)).isDirectory()) out.push(...walk(dir, path));
    else out.push(path);
  }
  return out;
}

/** Every asset an installed binary reads, as repo-relative paths. Run after `buildApp()`. */
export function packedPaths(root: string = ROOT): string[] {
  const paths: string[] = [];
  for (const f of readdirSync(join(root, "prompts")).sort()) if (f.endsWith(".md")) paths.push(`prompts/${f}`);
  for (const f of walk(join(root, "web", "public"))) paths.push(`web/public/${f}`);
  for (const f of readdirSync(join(root, "map", "queries")).sort()) if (f.endsWith(".scm")) paths.push(`map/queries/${f}`);
  for (const f of MAP_SOURCES) paths.push(`map/${f}`);
  for (const pkg of GRAMMAR_PACKAGES) {
    const dir = join(root, "node_modules", pkg);
    paths.push(`node_modules/${pkg}/package.json`);
    for (const f of readdirSync(dir).sort()) if (f.endsWith(".wasm")) paths.push(`node_modules/${pkg}/${f}`);
  }
  return paths;
}

export function hostTarget(platform: string = process.platform, arch: string = process.arch): Target {
  const t = `${platform}-${arch}`;
  if (!(TARGETS as readonly string[]).includes(t)) throw new Error(`no howdah build for ${t} — targets: ${TARGETS.join(", ")}`);
  return t as Target;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function run(argv: string[], cwd = ROOT): void {
  const r = Bun.spawnSync(argv, { cwd, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} … exited ${r.exitCode}`);
}

function commit(): string {
  if (process.env.HOWDAH_COMMIT) return process.env.HOWDAH_COMMIT;
  const r = Bun.spawnSync(["git", "-C", ROOT, "rev-parse", "--short", "HEAD"], { stdout: "pipe", stderr: "ignore" });
  const sha = new TextDecoder().decode(r.stdout).trim();
  return r.exitCode === 0 && sha ? sha : "unknown";
}

async function main(argv: string[]): Promise<void> {
  const wanted: string[] = [];
  let out = join(ROOT, "dist");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--target") wanted.push(argv[++i] ?? "");
    else if (argv[i] === "--out") out = argv[++i] ?? out;
    else throw new Error("usage: bun install/build.ts [--target host|all|<os>-<arch>]... [--out <dir>]");
  }
  const targets = [...new Set((wanted.length ? wanted : ["host"]).flatMap((t): Target[] => {
    if (t === "host") return [hostTarget()];
    if (t === "all") return [...TARGETS];
    if (!(TARGETS as readonly string[]).includes(t)) throw new Error(`unknown target "${t}" — have: host, all, ${TARGETS.join(", ")}`);
    return [t as Target];
  }))];

  // 1. the viewer
  const { buildApp } = await import("../web/server");
  await buildApp();

  // 2. the pack
  const entries: PackEntry[] = packedPaths().map((path) => ({ path, bytes: new Uint8Array(readFileSync(join(ROOT, path))) }));
  const pack = writePack(entries);
  const packPath = join(ROOT, "install", ".build", "assets.pack");
  mkdirSync(dirname(packPath), { recursive: true });
  writeFileSync(packPath, pack);
  const version = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  const sha = commit();
  const buildId = `${version}-${sha}-${sha256(pack).slice(0, 12)}`;
  console.log(`packed ${entries.length} files (${(pack.byteLength / 1e6).toFixed(1)} MB) — build ${buildId}`);

  // 3. one binary per target
  mkdirSync(out, { recursive: true });
  const sums: string[] = [];
  for (const target of targets) {
    const bin = join(out, `howdah-${target}`);
    rmSync(bin, { force: true });
    run([
      process.execPath, "build", "--compile", `--target=bun-${target}`,
      join("install", "entry.ts"), join("map", "worker.ts"),
      "--outfile", bin,
      "--external", "bun-plugin-tailwind",
      "--define", `HOWDAH_BUILD_VERSION=${JSON.stringify(version)}`,
      "--define", `HOWDAH_BUILD_COMMIT=${JSON.stringify(sha)}`,
      "--define", `HOWDAH_BUILD_ID=${JSON.stringify(buildId)}`,
    ]);
    // a cross-compiled or re-linked macOS binary is unsigned, and arm64 refuses to run one
    if (target.startsWith("darwin") && process.platform === "darwin") run(["codesign", "--force", "--sign", "-", bin]);
    // the tarball holds the binary under its installed name, with the licence files
    const stage = mkdtempSync(join(tmpdir(), "howdah-dist-"));
    try {
      copyFileSync(bin, join(stage, "howdah"));
      for (const f of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) if (existsSync(join(ROOT, f))) copyFileSync(join(ROOT, f), join(stage, f));
      const tarball = join(out, `howdah-${target}.tar.gz`);
      run(["tar", "-czf", tarball, "-C", stage, ...readdirSync(stage).sort()]);
      sums.push(`${sha256(new Uint8Array(readFileSync(tarball)))}  howdah-${target}.tar.gz`);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    console.log(`built ${bin}`);
  }
  writeFileSync(join(out, "checksums.txt"), sums.join("\n") + "\n");
  // `bun build --compile` leaves its scratch file in the working directory
  for (const f of readdirSync(ROOT)) if (/^\..*\.bun-build$/.test(f)) rmSync(join(ROOT, f), { force: true });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
