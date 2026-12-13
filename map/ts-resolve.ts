/**
 * TypeScript module resolution for the syntactic tier — HOW-103.
 *
 * Before this, a TS import resolved only when its specifier started with "." — so a tsconfig
 * `paths` alias (`@/lib/x`, `@ui/button`) and a workspace package (`@acme/shared`) never became
 * an import edge or a call edge, though both name a source file in the snapshot. This module
 * answers "which snapshot file does this specifier name?" from the snapshot alone (the
 * tsconfig*.json and package.json blobs `map/select.ts` captures), and it obeys the map
 * invariant: it NEVER guesses. Every case it cannot prove resolves to nothing:
 *
 *   - a tsconfig that does not parse (JSONC: comments and trailing commas are fine), or whose
 *     `extends` names a package or a file not in the snapshot, makes `paths` unknown — and then
 *     no non-relative specifier resolves for the files it governs, because an alias might have
 *     matched first;
 *   - a `baseUrl` anywhere in the governing chain refuses non-relative resolution: TS 7 removed
 *     it, older TS resolved bare names against it, and we cannot know which compiler is meant;
 *   - `paths` targets resolve relative to the config that DECLARED them (TS 7's rule); the most
 *     specific pattern wins and the first target naming a known path wins — if that path is a
 *     skipped or not-checked file (a `.d.ts`, a file too large) the answer is "no edge", never
 *     the next target;
 *   - a bare package name resolves only to a workspace member: exactly one package.json in the
 *     snapshot declares that name, its dir matches a `workspaces` glob of a package.json that is
 *     an ancestor of the importing file, and its `exports` (or `types`/`typings`/`main`/index)
 *     names a snapshot source. Any other `exports` shape, a duplicate name, an unreadable
 *     package.json, or a pnpm-workspace.yaml (not captured) is no edge.
 *
 * What is NOT modelled — tsconfig `include`/`exclude`/`files` (the governing config is simply
 * the nearest ancestor tsconfig.json), project references, re-export chains — is measured by
 * the compiler tier (`map/compiler.ts`, scored in CI by `map/score.ts`), not assumed away.
 *
 * Relative specifiers keep the exact tries `map/assemble.ts` always used, so maps of repos with
 * no aliases and no workspaces are byte-identical to before (the golden fixture pins it).
 *
 * Node-free apart from `posix` path arithmetic: a pure function of the snapshot.
 */

import { posix } from "node:path";
import type { Manifest } from "./types";

const TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export interface TsResolverInput {
  /** Snapshot source files (manifest.files keys): the only paths an answer may name. */
  sources: ReadonlySet<string>;
  /** Every path the snapshot knows: sources, skipped, not-checked, build manifests. */
  known: ReadonlySet<string>;
  /** tsconfig*.json and package.json manifests: path → text, null when the blob is unreadable. */
  manifests: ReadonlyMap<string, string | null>;
}

export interface TsResolver {
  /** The snapshot source file `specifier` (imported from `from`) names, or null if unproven. */
  resolve(from: string, specifier: string): string | null;
}

/** The manifests the resolver reads: every package.json and tsconfig*.json. */
export const TS_RESOLVE_MANIFEST = /(^|\/)(package\.json|tsconfig(\.[^/]*)?\.json)$/;

/** The resolver for a map manifest; `read` returns a build-manifest blob's text (null = unreadable). */
export function manifestTsResolver(manifest: Manifest, read: (path: string) => string | null): TsResolver {
  const sources = new Set(Object.keys(manifest.files));
  const manifestPaths = Object.keys(manifest.buildManifests).sort();
  const manifests = new Map<string, string | null>();
  for (const p of manifestPaths) if (TS_RESOLVE_MANIFEST.test(p)) manifests.set(p, read(p));
  const known = new Set([...sources, ...manifestPaths, ...manifest.skipped.map((x) => x.path), ...manifest.notChecked.map((x) => x.path)]);
  return tsResolver({ sources, known, manifests });
}

/** JSON with comments and trailing commas (tsconfig's dialect), or null if it still won't parse. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before `}` or `]` (strings are intact,
  // so do this on a pass that skips them too).
  let clean = "";
  for (let k = 0; k < out.length; k++) {
    const c = out[k];
    if (c === '"') {
      let j = k + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      clean += out.slice(k, j + 1);
      k = j;
      continue;
    }
    if (c === ",") {
      let j = k + 1;
      while (j < out.length && /\s/.test(out[j] ?? "")) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += c;
  }
  try {
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function dirOf(p: string): string {
  const d = posix.dirname(p);
  return d === "." ? "" : d;
}

/** Repo-relative join; null when the result escapes the repository. */
function join(dir: string, rel: string): string | null {
  const j = posix.normalize(posix.join(dir === "" ? "." : dir, rel));
  if (j === ".." || j.startsWith("../") || posix.isAbsolute(j)) return null;
  return j === "." ? "" : j.replace(/\/$/, "");
}

function under(file: string, dir: string): boolean {
  return dir === "" || file.startsWith(dir + "/");
}

// ── file tries ──────────────────────────────────────────────────────────────

/** A path hit: a source (edge), a known non-source (stop: no edge), or nothing (try on). */
type Hit = { file: string } | "stop" | null;

/** TypeScript's tries for a module path (bundler/node16 order), first known path wins. */
function fileTries(base: string, allowIndex: boolean): string[] {
  const m = /\.(m|c)?(j|t)sx?$/.exec(base);
  if (m !== null) {
    if (m[2] === "t") return [base];
    const stem = base.slice(0, -m[0].length);
    const mc = m[1] ?? "";
    // `./a.js` names `./a.ts` first (TS maps output extensions back to input).
    const ts = mc === "" ? [".ts", ".tsx", ".d.ts"] : [`.${mc}ts`, `.d.${mc}ts`];
    return [...ts.map((e) => stem + e), base];
  }
  const own = [".ts", ".tsx", ".d.ts", ".js", ".jsx"].map((e) => base + e);
  if (!allowIndex) return own;
  return [...own, ...[".ts", ".tsx", ".d.ts", ".js", ".jsx"].map((e) => `${base}/index${e}`)];
}

// ── tsconfig ────────────────────────────────────────────────────────────────

/** A config's effective `paths`: none, unknown (can't be proven), or patterns + where declared. */
type PathsState = { kind: "none" } | { kind: "unknown" } | { kind: "known"; dir: string; paths: Record<string, string[]> };

interface ConfigInfo {
  parsed: Record<string, unknown> | null;
  /** Repo-relative config paths it extends; null entry = an extends we cannot read. */
  extends: (string | null)[];
}

// ── the resolver ────────────────────────────────────────────────────────────

export function tsResolver(input: TsResolverInput): TsResolver {
  const { sources, known, manifests } = input;

  const hit = (base: string | null, allowIndex = true): Hit => {
    if (base === null) return null;
    for (const t of fileTries(base, allowIndex)) if (known.has(t)) return sources.has(t) ? { file: t } : "stop";
    // A directory holding a package.json: TS reads its types/main. We don't for paths targets —
    // say "stop" rather than guess an entry or fall through to a different answer.
    if (allowIndex && manifests.has(`${base === "" ? "" : base + "/"}package.json`)) return "stop";
    return null;
  };

  // ── tsconfig chain ──
  const configInfo = new Map<string, ConfigInfo>();
  const infoOf = (path: string): ConfigInfo => {
    const cached = configInfo.get(path);
    if (cached !== undefined) return cached;
    const text = manifests.get(path);
    const raw = text === undefined || text === null ? null : parseJsonc(text);
    const parsed = isObj(raw) ? raw : null;
    const ext = parsed?.extends;
    const list = ext === undefined ? [] : typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext : [null];
    const info: ConfigInfo = {
      parsed,
      extends: list.map((e) => {
        if (typeof e !== "string" || !(e.startsWith("./") || e.startsWith("../"))) return null;
        const p = join(dirOf(path), e.endsWith(".json") ? e : `${e}.json`);
        return p !== null && manifests.has(p) ? p : null;
      }),
    };
    configInfo.set(path, info);
    return info;
  };

  const pathsMemo = new Map<string, PathsState>();
  const effectivePaths = (path: string, seen: Set<string> = new Set()): PathsState => {
    const memo = pathsMemo.get(path);
    if (memo !== undefined) return memo;
    if (seen.has(path)) return { kind: "unknown" }; // an extends cycle: TS errors; we refuse
    seen.add(path);
    const info = infoOf(path);
    let out: PathsState;
    const co = info.parsed?.compilerOptions;
    if (info.parsed === null || (co !== undefined && !isObj(co))) out = { kind: "unknown" };
    else if (chainHasBaseUrl(path, new Set())) out = { kind: "unknown" };
    else if (isObj(co) && co.paths !== undefined) {
      const paths = parsePaths(co.paths);
      out = paths === null ? { kind: "unknown" } : { kind: "known", dir: dirOf(path), paths };
    } else {
      out = { kind: "none" };
      // Later extends entries override earlier ones; the nearest declaration wins.
      for (let i = info.extends.length - 1; i >= 0; i--) {
        const base = info.extends[i];
        const s = base === null || base === undefined ? ({ kind: "unknown" } as const) : effectivePaths(base, seen);
        if (s.kind !== "none") {
          out = s;
          break;
        }
      }
    }
    pathsMemo.set(path, out);
    return out;
  };
  /** Does `path` or any readable base set `baseUrl`? (An unreadable base already makes inherited
   *  `paths` unknown; a nearer config's own `paths` stand regardless, as in TS.) */
  const chainHasBaseUrl = (path: string, seen: Set<string>): boolean => {
    if (seen.has(path)) return false;
    seen.add(path);
    const info = infoOf(path);
    const co = info.parsed?.compilerOptions;
    if (isObj(co) && co.baseUrl !== undefined) return true;
    return info.extends.some((b) => b !== null && chainHasBaseUrl(b, seen));
  };

  const tsconfigs = [...manifests.keys()].filter((p) => posix.basename(p) === "tsconfig.json");
  const governing = (file: string): string | null => {
    let best: string | null = null;
    for (const c of tsconfigs) if (under(file, dirOf(c)) && (best === null || dirOf(c).length > dirOf(best).length)) best = c;
    return best;
  };

  const viaPaths = (state: Extract<PathsState, { kind: "known" }>, spec: string): Hit | "nomatch" => {
    let best: { key: string; star: string | null; prefixLen: number } | null = null;
    for (const key of Object.keys(state.paths)) {
      const star = key.indexOf("*");
      if (star < 0) {
        if (key === spec) {
          best = { key, star: null, prefixLen: Infinity };
          break;
        }
        continue;
      }
      const pre = key.slice(0, star);
      const suf = key.slice(star + 1);
      if (spec.length >= pre.length + suf.length && spec.startsWith(pre) && spec.endsWith(suf) && (best === null || pre.length > best.prefixLen)) {
        best = { key, star: spec.slice(pre.length, spec.length - suf.length), prefixLen: pre.length };
      }
    }
    if (best === null) return "nomatch";
    for (const target of state.paths[best.key] ?? []) {
      const t = best.star === null ? target : target.replace("*", best.star);
      const h = hit(join(state.dir, t));
      if (h !== null) return h;
    }
    return null; // matched, nothing found: TS goes on to node_modules
  };

  // ── workspaces ──
  const packages = new Map<string, Record<string, unknown> | null>();
  for (const [p, text] of manifests) {
    if (posix.basename(p) !== "package.json") continue;
    const raw = text === null ? null : parseJsonc(text);
    packages.set(p, isObj(raw) ? raw : null);
  }
  const anyUnreadable = [...packages.values()].some((v) => v === null);
  const byName = new Map<string, string[]>();
  for (const [p, pkg] of packages) {
    const name = pkg?.name;
    if (typeof name === "string") byName.set(name, [...(byName.get(name) ?? []), dirOf(p)]);
  }
  const workspaceRoots: { dir: string; globs: RegExp[] }[] = [];
  for (const [p, pkg] of packages) {
    const ws = pkg?.workspaces;
    const list = Array.isArray(ws) ? ws : isObj(ws) && Array.isArray(ws.packages) ? ws.packages : null;
    if (list === null) continue;
    const globs = list.filter((g): g is string => typeof g === "string" && !g.startsWith("!")).map(globToRegExp);
    workspaceRoots.push({ dir: dirOf(p), globs });
  }
  const isMember = (from: string, pkgDir: string): boolean =>
    workspaceRoots.some((r) => under(from, r.dir) && pkgDir !== r.dir && under(pkgDir, r.dir) && r.globs.some((g) => g.test(r.dir === "" ? pkgDir : pkgDir.slice(r.dir.length + 1))));

  const viaWorkspace = (from: string, spec: string): Hit => {
    if (anyUnreadable) return null;
    const m = /^((?:@[^/]+\/)?[^/@][^/]*)(\/.*)?$/.exec(spec);
    if (m === null || m[1] === undefined) return null;
    const dirs = byName.get(m[1]);
    if (dirs === undefined || dirs.length !== 1 || dirs[0] === undefined) return null;
    const dir = dirs[0];
    if (!isMember(from, dir)) return null;
    const pkg = packages.get(dir === "" ? "package.json" : `${dir}/package.json`);
    if (pkg === null || pkg === undefined) return null;
    const sub = m[2] === undefined ? "." : `.${m[2]}`;
    if (pkg.exports !== undefined) {
      const target = exportsTarget(pkg.exports, sub);
      if (target === null) return null;
      return hit(join(dir, target), false);
    }
    if (sub !== ".") return hit(join(dir, sub));
    for (const field of ["types", "typings", "main"]) {
      const v = pkg[field];
      if (typeof v === "string") {
        const h = hit(join(dir, v));
        if (h !== null) return h;
      }
    }
    return hit(join(dir, "index"), false);
  };

  return {
    resolve(from, spec) {
      if (spec.startsWith(".")) {
        const base = posix.normalize(posix.join(posix.dirname(from), spec));
        const stem = base.replace(/\.(m?js|cjs|jsx)$/, "");
        const tries = [base, ...TS_EXTS.map((e) => stem + e), ...TS_EXTS.map((e) => `${base}/index${e}`)];
        for (const t of tries) if (sources.has(t)) return t;
        return null;
      }
      if (spec.startsWith("/") || /^[a-z]+:/i.test(spec)) return null; // absolute, node:, http:
      const cfg = governing(from);
      const state: PathsState = cfg === null ? { kind: "none" } : effectivePaths(cfg);
      if (state.kind === "unknown") return null;
      if (state.kind === "known") {
        const h = viaPaths(state, spec);
        if (h !== "nomatch" && h !== null) return h === "stop" ? null : h.file;
      }
      const w = viaWorkspace(from, spec);
      return w === null || w === "stop" ? null : w.file;
    },
  };
}

function parsePaths(v: unknown): Record<string, string[]> | null {
  if (!isObj(v)) return null;
  const out: Record<string, string[]> = {};
  for (const [k, targets] of Object.entries(v)) {
    if ((k.match(/\*/g) ?? []).length > 1) return null;
    if (!Array.isArray(targets) || !targets.every((t): t is string => typeof t === "string" && (t.match(/\*/g) ?? []).length <= 1)) return null;
    out[k] = targets;
  }
  return out;
}

/** `*` = one path segment, `**` = any depth (npm/yarn/bun workspaces globs). */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/^\.\//, "").replace(/\/$/, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i] ?? "";
    if (c === "*" && g[i + 1] === "*") {
      re += ".*";
      i++;
      if (g[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const CONDITIONS = new Set(["types", "import", "default"]);

/** The target `exports` names for `sub` (`.` or `./x`), or null for any shape we don't prove. */
export function exportsTarget(exports: unknown, sub: string): string | null {
  if (typeof exports === "string") return sub === "." ? exports : null;
  if (!isObj(exports)) return null;
  const keys = Object.keys(exports);
  const subpaths = keys.filter((k) => k.startsWith("."));
  if (subpaths.length > 0 && subpaths.length !== keys.length) return null; // mixed: invalid
  if (subpaths.length === 0) return sub === "." ? pickCondition(exports) : null;
  if (sub in exports) return pickCondition(exports[sub]);
  let best: { key: string; star: string } | null = null;
  for (const k of subpaths) {
    const star = k.indexOf("*");
    if (star < 0 || k.indexOf("*", star + 1) >= 0) continue;
    const pre = k.slice(0, star);
    const suf = k.slice(star + 1);
    if (sub.length >= pre.length + suf.length && sub.startsWith(pre) && sub.endsWith(suf) && (best === null || pre.length > best.key.indexOf("*"))) {
      best = { key: k, star: sub.slice(pre.length, sub.length - suf.length) };
    }
  }
  if (best === null) return null;
  const t = pickCondition(exports[best.key]);
  if (t === null || (t.match(/\*/g) ?? []).length !== 1) return null;
  return t.replace("*", best.star);
}

function pickCondition(v: unknown): string | null {
  if (typeof v === "string") return v.startsWith("./") ? v : null;
  if (!isObj(v)) return null;
  for (const [k, x] of Object.entries(v)) if (CONDITIONS.has(k)) return pickCondition(x);
  return null;
}
