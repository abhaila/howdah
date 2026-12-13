/**
 * The TypeScript compiler tier — HOW-103. Used ONLY as the oracle `map/score.ts` scores the
 * syntactic tier against; nothing here is written into a map (that is the ticket's Fix 1, listed
 * as "Not done here" in the PR).
 *
 * TypeScript 7 is the Go port: there is no `ts.createProgram`. Its JS API is
 * `typescript/unstable/async`, an IPC client to the bundled tsgo binary (the `/sync` client
 * crashes under Bun). `typescript` is already a devDependency and is pinned EXACTLY in
 * package.json, because an `unstable` API may change shape in any release; so this module adds
 * no dependency. It is loaded lazily, and anything that goes wrong loading or spawning it makes
 * the whole tier `unavailable` with the reason — never a report of zeros.
 *
 * What it answers, per map TS file some tsconfig*.json project contains (others are listed as not
 * covered, with the reason, and are not scored):
 *   - every `import … from` / `export … from` specifier → the snapshot source file the checker's
 *     module symbol is declared in, or null (external, unresolved, a .d.ts);
 *   - every call whose callee resolves (through `getAliasedSymbol`) to a declaration in one
 *     snapshot file → an edge from the innermost map function entity around the call to the map
 *     function entity declared there. A call to something the map does not model (a class, a
 *     method of a type the map has no entity for) is ignored, not counted against the map.
 *
 * The checker reports paths realpath'd and, on a case-insensitive file system, LOWERCASED; they
 * are mapped back through a table built from the map's own files, never by string surgery.
 */

import { realpathSync } from "node:fs";
import { join } from "node:path";
import { edgeKey } from "./keys";
import type { AssembledMap, Entity } from "./types";

export interface CompilerCall {
  key: string;
  from: string;
  to: string;
  evidence: string;
}

export interface CompilerTier {
  available: true;
  /** Map TS files a project contains — the only files scored. */
  covered: Set<string>;
  notCovered: { path: string; reason: string }[];
  /** `file:line:specifier` → the snapshot source file it names, or null. */
  modules: Map<string, string | null>;
  calls: CompilerCall[];
  /** The tsconfig*.json files opened as projects. */
  projects: string[];
}

export type CompilerResult = CompilerTier | { available: false; reason: string };

const ALIAS = 2097152; // SymbolFlags.Alias

type Api = typeof import("typescript/unstable/async");
type AstMod = typeof import("typescript/unstable/ast");
type TsNode = import("typescript/unstable/ast").Node;
type TsSourceFile = import("typescript/unstable/ast").SourceFile;
type TsSymbol = import("typescript/unstable/async").Symbol;
type TsProject = import("typescript/unstable/async").Project;

export function moduleKey(file: string, line: number, specifier: string): string {
  return `${file}:${line}:${specifier}`;
}

/** Run the compiler tier over `repoDir`, for the TS files of `map` (extracted from that dir). */
export async function compilerTier(repoDir: string, map: AssembledMap, tsconfigs: string[]): Promise<CompilerResult> {
  let mod: Api;
  let ast: AstMod;
  try {
    mod = await import("typescript/unstable/async");
    ast = await import("typescript/unstable/ast");
  } catch (e) {
    return { available: false, reason: `compiler tier unavailable: typescript/unstable/async did not load (${(e as Error).message})` };
  }
  const SK = ast.SyntaxKind;
  const tsFiles = map.files.filter((f) => f.module !== undefined).map((f) => f.path);
  const sources = new Set(map.files.map((f) => f.path));

  // checker path → repo-relative map file; a case-fold collision maps to nothing
  const byPath = new Map<string, string | null>();
  const put = (k: string, f: string) => byPath.set(k, byPath.has(k) && byPath.get(k) !== f ? null : f);
  for (const f of map.files) {
    const abs = join(repoDir, f.path);
    put(abs, f.path);
    put(abs.toLowerCase(), f.path);
    try {
      const real = realpathSync(abs);
      put(real, f.path);
      put(real.toLowerCase(), f.path);
    } catch {
      /* not on disk: the map was extracted from a commit that differs — it simply won't map */
    }
  }
  const toRepo = (p: string): string | null => byPath.get(p) ?? byPath.get(p.toLowerCase()) ?? null;

  // deepest config first; at one depth `tsconfig.json` before its variants
  const depth = (p: string) => p.split("/").length;
  const configs = [...tsconfigs].sort((a, b) => depth(b) - depth(a) || Number(!a.endsWith("/tsconfig.json") && a !== "tsconfig.json") - Number(!b.endsWith("/tsconfig.json") && b !== "tsconfig.json") || a.localeCompare(b));
  if (configs.length === 0) return { available: false, reason: "compiler tier unavailable: the snapshot has no tsconfig*.json to open as a project" };

  let api: InstanceType<Api["API"]> | undefined;
  try {
    api = new mod.API({ cwd: repoDir });
    const snap = await api.updateSnapshot({ openProjects: configs.map((c) => join(repoDir, c)) });
    const projects: { config: string; project: TsProject }[] = [];
    for (const c of configs) {
      const p = snap.getProject(join(repoDir, c)) ?? snap.getProjects().find((x) => toRepoConfig(x.configFileName) === c);
      if (p !== undefined) projects.push({ config: c, project: p });
    }
    function toRepoConfig(abs: string): string | null {
      for (const c of configs) if (abs.toLowerCase() === join(repoDir, c).toLowerCase() || abs.toLowerCase() === safeReal(join(repoDir, c)).toLowerCase()) return c;
      return null;
    }

    const owner = new Map<string, { config: string; project: TsProject }>();
    for (const p of projects) {
      for (const name of await p.project.program.getSourceFileNames()) {
        const f = toRepo(name);
        if (f !== null && !owner.has(f)) owner.set(f, p);
      }
    }
    const covered = new Set<string>();
    const notCovered: { path: string; reason: string }[] = [];
    for (const f of tsFiles) {
      if (owner.has(f)) covered.add(f);
      else notCovered.push({ path: f, reason: "no tsconfig*.json project in the snapshot includes this file" });
    }

    // function entities by file, for callers (innermost range) and targets (declaration line)
    const fnsByFile = new Map<string, Entity[]>();
    for (const e of map.entities) {
      if (e.kind !== "function") continue;
      fnsByFile.set(e.file, [...(fnsByFile.get(e.file) ?? []), e]);
    }
    const innermost = (file: string, line: number): Entity | undefined => {
      let best: Entity | undefined;
      for (const e of fnsByFile.get(file) ?? []) if (e.line <= line && line <= e.endLine && (best === undefined || e.endLine - e.line < best.endLine - best.line)) best = e;
      return best;
    };

    const modules = new Map<string, string | null>();
    const calls = new Map<string, CompilerCall>();
    const aliasCache = new Map<number, TsSymbol>();
    const declLineCache = new Map<string, number | null>();

    for (const file of [...covered].sort()) {
      const { project } = owner.get(file) as { project: TsProject };
      const sf = (await project.program.getSourceFile(join(repoDir, file))) as TsSourceFile | undefined;
      if (sf === undefined) continue;
      const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
      const specs: { node: TsNode; key: string }[] = [];
      const callees: { node: TsNode; line: number }[] = [];
      const visit = (n: TsNode): void => {
        if (n.kind === SK.ImportDeclaration || n.kind === SK.ExportDeclaration) {
          const spec = (n as unknown as { moduleSpecifier?: TsNode & { text?: string } }).moduleSpecifier;
          if (spec !== undefined && spec.kind === SK.StringLiteral && typeof spec.text === "string") specs.push({ node: spec, key: moduleKey(file, lineOf(n.getStart(sf)), spec.text) });
        }
        if (n.kind === SK.CallExpression) {
          const callee = (n as unknown as { expression: TsNode & { name?: TsNode } }).expression;
          const target = callee.kind === SK.Identifier ? callee : callee.kind === SK.PropertyAccessExpression ? callee.name : undefined;
          if (target !== undefined) callees.push({ node: target, line: lineOf(target.getStart(sf)) });
        }
        n.forEachChild(visit);
      };
      visit(sf);

      if (specs.length > 0) {
        const syms = await project.checker.getSymbolAtLocation(specs.map((s) => s.node));
        specs.forEach((s, i) => {
          const decl = syms[i]?.declarations ?? [];
          const files = new Set(decl.map((d) => toRepo(d.path)));
          const only = files.size === 1 ? [...files][0] : null;
          modules.set(s.key, only !== null && only !== undefined && sources.has(only) ? only : null);
        });
      }

      if (callees.length > 0) {
        const syms = await project.checker.getSymbolAtLocation(callees.map((c) => c.node));
        for (let i = 0; i < callees.length; i++) {
          const c = callees[i];
          let sym = syms[i];
          if (c === undefined || sym === undefined) continue;
          const caller = innermost(file, c.line);
          if (caller === undefined) continue;
          if ((sym.flags & ALIAS) !== 0) {
            const cached = aliasCache.get(sym.id);
            const resolved = cached ?? (await project.checker.getAliasedSymbol(sym));
            aliasCache.set(sym.id, resolved);
            sym = resolved;
          }
          const decls = sym.declarations;
          const targetFiles = new Set(decls.map((d) => toRepo(d.path)));
          if (targetFiles.size !== 1) continue;
          const tfile = [...targetFiles][0];
          if (tfile === null || tfile === undefined || !sources.has(tfile)) continue;
          // Every declaration's line: an overloaded function's first declaration is a signature,
          // and the map keys the implementation.
          const dlines: number[] = [];
          for (const handle of decls.slice(0, 8)) {
            const hk = `${handle.path}#${handle.index}`;
            let dline = declLineCache.get(hk);
            if (dline === undefined) {
              const node = await handle.resolve(project);
              dline = node === undefined ? null : node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
              declLineCache.set(hk, dline);
            }
            if (dline !== null) dlines.push(dline);
          }
          const fns = fnsByFile.get(tfile) ?? [];
          const exact = fns.filter((e) => dlines.includes(e.line));
          const named = fns.filter((e) => e.name === sym.name && dlines.some((l) => e.line <= l && l <= e.endLine));
          const pick = exact.length === 1 ? exact[0] : exact.length === 0 && named.length === 1 ? named[0] : undefined;
          if (pick === undefined || pick.key === caller.key) continue;
          const key = edgeKey(caller.key, pick.key, "call");
          if (!calls.has(key)) calls.set(key, { key, from: caller.key, to: pick.key, evidence: `${file}:${c.line}` });
        }
      }
    }
    return { available: true, covered, notCovered, modules, calls: [...calls.values()], projects: projects.map((p) => p.config) };
  } catch (e) {
    return { available: false, reason: `compiler tier unavailable: ${(e as Error).message}` };
  } finally {
    await api?.close().catch(() => undefined);
  }
}

function safeReal(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
