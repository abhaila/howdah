/**
 * Every repo-relative path Howdah reads at run time goes through this module — HOW-141.
 *
 * Howdah runs two ways. From a checkout (`bun cli/main.ts …`) its prompts, the viewer's
 * `web/public`, the map's queries and the tree-sitter grammars are files beside the source.
 * From the installed binary (`bun build --compile`, install/build.ts) there is no checkout:
 * the same files travel inside the binary as one pack (install/pack.ts) and are unpacked once
 * per build into a cache directory that MIRRORS the repo layout. So one changed root serves
 * every reader, and the map's source hashes and grammar version strings are computed by the
 * same code over the same bytes either way.
 *
 * The rule, held by install/repo-reads.test.ts: no other run-time module may ask where it is
 * (`import.meta.dir`, `import.meta.url`, `require.resolve`, …). It asks here instead:
 *
 *   assetRoot()    what Howdah READS: the checkout in dev, the unpacked cache when installed.
 *   sourceRoot()   the checkout itself, for the things that need one (scaffolding a .ts
 *                  graph, the prompt revision loop). It THROWS when installed, in one
 *                  sentence — that throw is the dev-only flag.
 *   selfCommand()  the argv that starts Howdah again (a detached resume, a child run, the
 *                  map CLI, claude's diagnostics hook, the QA browser's MCP server). In dev it
 *                  is exactly what each site spawned before; installed, it is the binary.
 *
 * "Installed" is decided at BUILD time: install/build.ts passes `--define` for the three
 * constants below, in every entrypoint of the binary (the parse worker included, which never
 * runs install/entry.ts and so must be able to find the unpacked tree by itself).
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { unpackTo } from "./pack";

declare const HOWDAH_BUILD_VERSION: string | undefined;
declare const HOWDAH_BUILD_COMMIT: string | undefined;
declare const HOWDAH_BUILD_ID: string | undefined;

export interface BuildInfo {
  version: string;
  commit: string;
}

interface Install {
  /** the unpacked asset tree */
  root: string;
  /** the binary to start again */
  exec: string;
  build: BuildInfo;
}

/** the things an installed binary starts itself as, beside the CLI */
export type InternalEntry = "map-cli" | "diagnostics-hook" | "qa-browser-mcp";
export const INTERNAL_VERB = "__internal";

const CHECKOUT = join(import.meta.dir, "..");

/** where unpacked builds live: `$HOWDAH_ASSETS_DIR`, else the platform's cache directory */
export function assetCacheDir(env: Record<string, string | undefined> = process.env, platform: string = process.platform): string {
  if (env.HOWDAH_ASSETS_DIR) return env.HOWDAH_ASSETS_DIR;
  const home = env.HOME || homedir();
  if (platform === "darwin") return join(home, "Library", "Caches", "howdah");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "howdah");
}

function compiledInstall(): Install | null {
  if (typeof HOWDAH_BUILD_ID === "undefined") return null;
  return {
    root: join(assetCacheDir(), HOWDAH_BUILD_ID),
    exec: process.execPath,
    build: {
      version: typeof HOWDAH_BUILD_VERSION === "undefined" ? "unknown" : HOWDAH_BUILD_VERSION,
      commit: typeof HOWDAH_BUILD_COMMIT === "undefined" ? "unknown" : HOWDAH_BUILD_COMMIT,
    },
  };
}

let override: Install | null | undefined;
function install(): Install | null {
  return override === undefined ? compiledInstall() : override;
}

/** Tests only: behave as an installed binary (or, with `null`, as a checkout); `undefined` restores. */
export function setInstallForTest(state: Install | null | undefined): void {
  override = state;
}

export function isInstalled(): boolean {
  return install() !== null;
}

/** The root of what Howdah reads at run time. Mirrors the repo layout in both modes. */
export function assetRoot(): string {
  return install()?.root ?? CHECKOUT;
}

/** The checkout. Refuses in an installed binary: `what` finishes the sentence "… needs a source checkout". */
export function sourceRoot(what: string): string {
  if (install() !== null) throw new Error(notInstalledReason(what));
  return CHECKOUT;
}

export function notInstalledReason(what: string): string {
  return `${what} needs a source checkout of Howdah, and this is the installed binary — clone the repository and run it with bun for that.`;
}

/** Unpack the embedded pack if this build has not been unpacked yet. Called once, by install/entry.ts. */
export async function ensureAssets(packPath: string): Promise<void> {
  const here = install();
  if (here === null) return;
  if (existsSync(join(here.root, ".complete"))) return;
  const bytes = new Uint8Array(await Bun.file(packPath).arrayBuffer());
  unpackTo(here.root, () => bytes);
}

/** argv that starts Howdah's CLI again with `args`. */
export function selfCommand(args: string[]): string[] {
  const here = install();
  return here === null ? ["bun", join(CHECKOUT, "cli", "main.ts"), ...args] : [here.exec, ...args];
}

const INTERNAL_SCRIPT: Record<InternalEntry, string[]> = {
  "map-cli": ["map", "cli.ts"],
  "diagnostics-hook": ["engine", "hooks", "diagnostics.ts"],
  "qa-browser-mcp": ["engine", "executors", "qa-browser-mcp.ts"],
};

/** argv that starts one of Howdah's own helper programs. */
export function internalCommand(entry: InternalEntry, args: string[] = []): string[] {
  const here = install();
  return here === null
    ? [process.execPath, join(CHECKOUT, ...INTERNAL_SCRIPT[entry]), ...args]
    : [here.exec, INTERNAL_VERB, entry, ...args];
}

/**
 * What `new Worker(…)` is given for the map's parse worker. In the binary the worker is a
 * second entrypoint, addressed relative to the entrypoints' common root (measured: a URL
 * built from `import.meta.url` resolves to the bundle's flat root and is not found).
 */
export function mapWorkerEntry(): string {
  return install() === null ? pathToFileURL(join(CHECKOUT, "map", "worker.ts")).href : "./map/worker.ts";
}

const require = createRequire(import.meta.url);

/** The directory of an npm package whose FILES are read at run time (grammars), or null. */
export function packageDir(pkg: string): string | null {
  const here = install();
  if (here !== null) {
    const dir = join(here.root, "node_modules", pkg);
    return existsSync(join(dir, "package.json")) ? dir : null;
  }
  try {
    return dirname(require.resolve(`${pkg}/package.json`));
  } catch {
    return null;
  }
}

let devInfo: BuildInfo | undefined;
/** version and commit: baked into the binary; from package.json and git in a checkout */
export function buildInfo(): BuildInfo {
  const here = install();
  if (here !== null) return here.build;
  if (devInfo) return devInfo;
  let version = "unknown";
  try {
    const v = (JSON.parse(readFileSync(join(CHECKOUT, "package.json"), "utf8")) as { version?: unknown }).version;
    if (typeof v === "string") version = v;
  } catch { /* unknown */ }
  let commit = "dev";
  try {
    const r = Bun.spawnSync(["git", "-C", CHECKOUT, "rev-parse", "--short", "HEAD"], { stdout: "pipe", stderr: "ignore" });
    const sha = new TextDecoder().decode(r.stdout).trim();
    if (r.exitCode === 0 && /^[0-9a-f]{4,40}$/.test(sha)) commit = sha;
  } catch { /* dev */ }
  devInfo = { version, commit };
  return devInfo;
}

export function versionLine(): string {
  const { version, commit } = buildInfo();
  return `howdah ${version} (${commit})`;
}
