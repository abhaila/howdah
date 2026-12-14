/**
 * The `bunx howdah` launcher — HOW-141. No dependencies and no install script (bun does not
 * run lifecycle scripts for a package it was not told to trust), so the binary is fetched on
 * FIRST USE:
 *
 *   1. map this platform to a release asset (macOS arm64/x64, Linux x64);
 *   2. download `howdah-<os>-<arch>.tar.gz` from the GitHub release of THIS package's version;
 *   3. refuse it unless its sha256 is the one in `checksums.json`, which was stamped into this
 *      package when it was published from the same build;
 *   4. unpack it into the cache (a temp sibling renamed into place: a half-written binary is
 *      never run, and overwriting a signed macOS binary in place gets the new one killed);
 *   5. run it with the same arguments, stdio, signals and exit code.
 *
 * HOWDAH_RELEASE_BASE overrides where the tarball is fetched from (a mirror, or a test's
 * local server); the checksum is still checked. HOWDAH_BIN_CACHE overrides the cache.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = "abhaila/howdah";
const SUPPORTED = ["darwin-arm64", "darwin-x64", "linux-x64"];

/** `darwin-arm64` and so on, or a refusal that names what is supported */
export function targetFor(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  if (!SUPPORTED.includes(target)) throw new Error(`there is no howdah binary for ${platform} ${arch} — supported: ${SUPPORTED.join(", ")}`);
  return target;
}

export function cacheDir(env = process.env, platform = process.platform) {
  if (env.HOWDAH_BIN_CACHE) return env.HOWDAH_BIN_CACHE;
  const home = env.HOME || homedir();
  if (platform === "darwin") return join(home, "Library", "Caches", "howdah", "bin");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "howdah", "bin");
}

export function readPackage(dir = PACKAGE_DIR) {
  const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  let checksums = {};
  try {
    checksums = JSON.parse(readFileSync(join(dir, "checksums.json"), "utf8"));
  } catch {
    // an unpublished copy (the repository's template) carries none, and nothing is run unchecked
  }
  return { version, checksums };
}

/** The binary for this package's version, downloading and checking it if it is not cached. */
export async function ensureBinary(opts = {}) {
  const env = opts.env ?? process.env;
  const { version, checksums } = opts.package ?? readPackage();
  const target = opts.target ?? targetFor();
  const dir = join(opts.cache ?? cacheDir(env), `${version}-${target}`);
  const bin = join(dir, "howdah");
  if (existsSync(bin)) return bin;

  const asset = `howdah-${target}.tar.gz`;
  const want = checksums[asset];
  if (typeof want !== "string" || !/^[0-9a-f]{64}$/.test(want))
    throw new Error(`this copy of the howdah package has no checksum for ${asset}, so nothing was downloaded — install a published version`);
  const base = env.HOWDAH_RELEASE_BASE || `https://github.com/${REPO}/releases/download/v${version}`;
  const url = `${base}/${asset}`;
  (opts.log ?? ((line) => process.stderr.write(line + "\n")))(`howdah: downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`could not download ${url} (HTTP ${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== want) throw new Error(`${asset} does not match its published sha256 (expected ${want}, got ${got}) — refusing to run it`);

  const temp = `${dir}.tmp-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  try {
    const tarball = join(temp, asset);
    writeFileSync(tarball, bytes);
    const tar = spawnSync("tar", ["-xzf", tarball, "-C", temp], { stdio: ["ignore", "ignore", "pipe"] });
    if (tar.status !== 0) throw new Error(`could not unpack ${asset}: ${String(tar.stderr ?? "").trim() || "tar failed"}`);
    rmSync(tarball, { force: true });
    if (!existsSync(join(temp, "howdah"))) throw new Error(`${asset} holds no howdah binary`);
    chmodSync(join(temp, "howdah"), 0o755);
    try {
      renameSync(temp, dir);
    } catch (err) {
      if (!existsSync(bin)) throw err; // another launcher got there first: its copy is the same build's
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return bin;
}

/** Run howdah with `args`; resolves to its exit code. */
export async function run(args, opts = {}) {
  const bin = await ensureBinary(opts);
  return await new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: "inherit", env: opts.env ?? process.env });
    const forward = (signal) => () => { try { child.kill(signal); } catch { /* already gone */ } };
    const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => [s, forward(s)]);
    for (const [s, h] of handlers) process.on(s, h);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      for (const [s, h] of handlers) process.off(s, h);
      resolve(code ?? (signal ? 128 + 15 : 1));
    });
  });
}
