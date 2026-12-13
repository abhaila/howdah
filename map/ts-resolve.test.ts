/**
 * HOW-103: `map/ts-resolve.ts` — every rule that resolves a TS specifier, and every rule that
 * REFUSES one (the map never presents a guess as fact), each on a tiny in-memory snapshot.
 */

import { describe, expect, test } from "bun:test";
import { exportsTarget, globToRegExp, parseJsonc, tsResolver } from "./ts-resolve";

interface Snap {
  sources?: string[];
  skipped?: string[];
  manifests?: Record<string, string | object | null>;
}

function resolver(s: Snap) {
  const sources = new Set(s.sources ?? []);
  const manifests = new Map<string, string | null>();
  for (const [p, v] of Object.entries(s.manifests ?? {})) manifests.set(p, v === null || typeof v === "string" ? v : JSON.stringify(v));
  const known = new Set([...sources, ...(s.skipped ?? []), ...manifests.keys()]);
  return tsResolver({ sources, known, manifests });
}

const tsconfig = (compilerOptions: object, extra: object = {}) => ({ compilerOptions, ...extra });

describe("parseJsonc", () => {
  test("comments, trailing commas, and comment-like text inside strings", () => {
    expect(parseJsonc('{\n // c\n "a": "x//y", /* b */ "b": [1, 2,],\n}')).toEqual({ a: "x//y", b: [1, 2] });
    expect(parseJsonc('{"a": "q\\"//", "b": 1}')).toEqual({ a: 'q"//', b: 1 });
    expect(parseJsonc("{ nope")).toBeNull();
  });
});

describe("relative specifiers (unchanged)", () => {
  test("extension and index tries; .js names .ts", () => {
    const r = resolver({ sources: ["src/a.ts", "src/b/index.tsx", "src/c.ts"] });
    expect(r.resolve("src/x.ts", "./a")).toBe("src/a.ts");
    expect(r.resolve("src/x.ts", "./b")).toBe("src/b/index.tsx");
    expect(r.resolve("src/x.ts", "./c.js")).toBe("src/c.ts");
    expect(r.resolve("src/x.ts", "./missing")).toBeNull();
  });
});

describe("tsconfig paths", () => {
  test("exact key and one-star pattern", () => {
    const r = resolver({
      sources: ["src/lib/util.ts", "src/env.ts", "app/main.ts"],
      manifests: { "tsconfig.json": tsconfig({ paths: { "@/*": ["./src/*"], env: ["./src/env.ts"] } }) },
    });
    expect(r.resolve("app/main.ts", "@/lib/util")).toBe("src/lib/util.ts");
    expect(r.resolve("app/main.ts", "@/lib/util.js")).toBe("src/lib/util.ts");
    expect(r.resolve("app/main.ts", "env")).toBe("src/env.ts");
  });

  test("the longest prefix wins", () => {
    const r = resolver({
      sources: ["a/x.ts", "b/x.ts", "m.ts"],
      manifests: { "tsconfig.json": tsconfig({ paths: { "@/*": ["./a/*"], "@/deep/*": ["./b/*"] } }) },
    });
    expect(r.resolve("m.ts", "@/deep/x")).toBe("b/x.ts");
    expect(r.resolve("m.ts", "@/x")).toBe("a/x.ts");
  });

  test("the first target naming a known path wins — and a skipped one stops resolution", () => {
    const r = resolver({
      sources: ["real/x.ts", "real/y.ts", "m.ts"],
      skipped: ["types/y.d.ts"],
      manifests: { "tsconfig.json": tsconfig({ paths: { "@m/*": ["./missing/*", "./real/*"], "@t/*": ["./types/*", "./real/*"] } }) },
    });
    expect(r.resolve("m.ts", "@m/x")).toBe("real/x.ts");
    expect(r.resolve("m.ts", "@t/y")).toBeNull();
  });

  test("inherited paths stay relative to the DECLARING config", () => {
    const r = resolver({
      sources: ["packages/ui/src/b.ts", "apps/web/src/m.ts", "apps/web/packages/ui/src/b.ts"],
      manifests: {
        "tsconfig.json": tsconfig({ paths: { "@ui/*": ["./packages/ui/src/*"] } }),
        "apps/web/tsconfig.json": { extends: "../../tsconfig.json", compilerOptions: { strict: true } },
      },
    });
    expect(r.resolve("apps/web/src/m.ts", "@ui/b")).toBe("packages/ui/src/b.ts");
  });

  test("array extends: the later entry wins; extensionless extends gets .json", () => {
    const r = resolver({
      sources: ["one/x.ts", "two/x.ts", "m.ts"],
      manifests: {
        "tsconfig.a.json": tsconfig({ paths: { "@/*": ["./one/*"] } }),
        "tsconfig.b.json": tsconfig({ paths: { "@/*": ["./two/*"] } }),
        "tsconfig.json": { extends: ["./tsconfig.a.json", "./tsconfig.b"] },
      },
    });
    expect(r.resolve("m.ts", "@/x")).toBe("two/x.ts");
  });

  test("a baseUrl anywhere in the chain refuses non-relative resolution", () => {
    const r = resolver({
      sources: ["src/x.ts", "m.ts", "src/y.ts"],
      manifests: {
        "tsconfig.base.json": tsconfig({ baseUrl: "./src" }),
        "tsconfig.json": { extends: "./tsconfig.base.json", compilerOptions: { paths: { "@/*": ["./src/*"] } } },
      },
    });
    expect(r.resolve("m.ts", "@/x")).toBeNull();
    expect(r.resolve("m.ts", "./src/y")).toBe("src/y.ts");
  });

  test("a package or missing extends makes inherited paths unknown — unless the config declares its own", () => {
    const pkgExtends = resolver({
      sources: ["src/x.ts", "m.ts"],
      manifests: {
        "package.json": { name: "root", workspaces: ["pk/*"] },
        "pk/s/package.json": { name: "@ws/s", main: "./i.ts" },
        "tsconfig.json": { extends: "@tsconfig/strictest/tsconfig.json" },
      },
    });
    expect(pkgExtends.resolve("m.ts", "@/x")).toBeNull();
    expect(pkgExtends.resolve("m.ts", "@ws/s")).toBeNull(); // an alias might have matched first
    const missing = resolver({ sources: ["src/x.ts", "m.ts"], manifests: { "tsconfig.json": { extends: "./nope.json" } } });
    expect(missing.resolve("m.ts", "@/x")).toBeNull();
    const own = resolver({
      sources: ["src/x.ts", "m.ts"],
      manifests: { "tsconfig.json": { extends: "@tsconfig/strictest/tsconfig.json", compilerOptions: { paths: { "@/*": ["./src/*"] } } } },
    });
    expect(own.resolve("m.ts", "@/x")).toBe("src/x.ts");
  });

  test("an unparseable tsconfig gives no alias resolution", () => {
    const r = resolver({ sources: ["src/x.ts", "m.ts"], manifests: { "tsconfig.json": '{ "compilerOptions": { "paths": ' } });
    expect(r.resolve("m.ts", "@/x")).toBeNull();
  });

  test("the nearest tsconfig governs", () => {
    const r = resolver({
      sources: ["src/x.ts", "sub/m.ts", "m.ts"],
      manifests: { "tsconfig.json": tsconfig({ paths: { "@/*": ["./src/*"] } }), "sub/tsconfig.json": tsconfig({ strict: true }) },
    });
    expect(r.resolve("m.ts", "@/x")).toBe("src/x.ts");
    expect(r.resolve("sub/m.ts", "@/x")).toBeNull();
  });
});

describe("workspace packages", () => {
  const base = {
    "package.json": { name: "root", workspaces: ["apps/*", "packages/*"] },
    "apps/web/package.json": { name: "@ws/web" },
  };

  test("exports string, conditions in key order, and a `*` subpath", () => {
    const r = resolver({
      sources: ["apps/web/m.ts", "packages/a/src/index.ts", "packages/b/src/main.ts", "packages/c/src/x/y.ts"],
      manifests: {
        ...base,
        "packages/a/package.json": { name: "@ws/a", exports: "./src/index.ts" },
        "packages/b/package.json": { name: "@ws/b", exports: { ".": { require: "./cjs.cjs", import: "./src/main.ts", default: "./other.ts" } } },
        "packages/c/package.json": { name: "@ws/c", exports: { "./*": "./src/*.ts" } },
      },
    });
    expect(r.resolve("apps/web/m.ts", "@ws/a")).toBe("packages/a/src/index.ts");
    expect(r.resolve("apps/web/m.ts", "@ws/b")).toBe("packages/b/src/main.ts");
    expect(r.resolve("apps/web/m.ts", "@ws/c/x/y")).toBe("packages/c/src/x/y.ts");
    expect(r.resolve("apps/web/m.ts", "@ws/a/sub")).toBeNull(); // not exported
  });

  test("types, main and index fallbacks; a subpath without exports", () => {
    const r = resolver({
      sources: ["apps/web/m.ts", "packages/t/src/t.ts", "packages/m/lib.ts", "packages/i/index.ts", "packages/m/deep/x.ts"],
      manifests: {
        ...base,
        "packages/t/package.json": { name: "t", types: "./src/t.ts" },
        "packages/m/package.json": { name: "m", main: "./lib" },
        "packages/i/package.json": { name: "i" },
      },
    });
    expect(r.resolve("apps/web/m.ts", "t")).toBe("packages/t/src/t.ts");
    expect(r.resolve("apps/web/m.ts", "m")).toBe("packages/m/lib.ts");
    expect(r.resolve("apps/web/m.ts", "m/deep/x")).toBe("packages/m/deep/x.ts");
    expect(r.resolve("apps/web/m.ts", "i")).toBe("packages/i/index.ts");
  });

  test("an entry that is a skipped .d.ts is no edge", () => {
    const r = resolver({
      sources: ["apps/web/m.ts", "packages/d/src/index.ts"],
      skipped: ["packages/d/dist/index.d.ts"],
      manifests: { ...base, "packages/d/package.json": { name: "d", types: "./dist/index.d.ts", main: "./src/index.ts" } },
    });
    expect(r.resolve("apps/web/m.ts", "d")).toBeNull();
  });

  test("refusals: duplicate name, non-member, external, outside the workspace root, unreadable package.json", () => {
    const r = resolver({
      sources: ["apps/web/m.ts", "packages/a/i.ts", "packages/b/i.ts", "tools/x/i.ts", "elsewhere/m.ts"],
      manifests: {
        "package.json": { name: "root" },
        "ws/package.json": { name: "ws", workspaces: ["apps/*", "packages/*"] },
        "apps/web/package.json": { name: "@ws/web" },
        "packages/a/package.json": { name: "dup", main: "./i.ts" },
        "packages/b/package.json": { name: "dup", main: "./i.ts" },
        "tools/x/package.json": { name: "lonely", main: "./i.ts" },
      },
    });
    expect(r.resolve("apps/web/m.ts", "dup")).toBeNull();
    expect(r.resolve("apps/web/m.ts", "lonely")).toBeNull();
    expect(r.resolve("apps/web/m.ts", "react")).toBeNull();
    const ok = resolver({
      sources: ["apps/web/m.ts", "packages/a/i.ts", "elsewhere/m.ts"],
      manifests: { ...base, "packages/a/package.json": { name: "a", main: "./i.ts" }, "elsewhere/package.json": { name: "e" } },
    });
    expect(ok.resolve("apps/web/m.ts", "a")).toBe("packages/a/i.ts");
    const outside = resolver({
      sources: ["apps/web/m.ts", "packages/a/i.ts", "other/m.ts"],
      manifests: { "apps/package.json": { name: "r", workspaces: ["web"] }, "packages/a/package.json": { name: "a", main: "./i.ts" } },
    });
    expect(outside.resolve("apps/web/m.ts", "a")).toBeNull();
    const unreadable = resolver({
      sources: ["apps/web/m.ts", "packages/a/i.ts"],
      manifests: { ...base, "packages/a/package.json": { name: "a", main: "./i.ts" }, "packages/z/package.json": null },
    });
    expect(unreadable.resolve("apps/web/m.ts", "a")).toBeNull();
  });

  test("an alias that matches but resolves nothing falls through to the workspace", () => {
    const r = resolver({
      sources: ["apps/web/m.ts", "packages/s/i.ts"],
      manifests: { ...base, "tsconfig.json": tsconfig({ paths: { "@ws/*": ["./nowhere/*"] } }), "packages/s/package.json": { name: "@ws/s", main: "./i.ts" } },
    });
    expect(r.resolve("apps/web/m.ts", "@ws/s")).toBe("packages/s/i.ts");
  });

  test("{ packages: [...] } and ** globs", () => {
    const r = resolver({
      sources: ["m.ts", "libs/a/b/i.ts"],
      manifests: { "package.json": { name: "r", workspaces: { packages: ["libs/**"] } }, "libs/a/b/package.json": { name: "deep", main: "./i.ts" } },
    });
    expect(r.resolve("m.ts", "deep")).toBe("libs/a/b/i.ts");
  });
});

describe("helpers", () => {
  test("globToRegExp", () => {
    expect(globToRegExp("apps/*").test("apps/web")).toBe(true);
    expect(globToRegExp("apps/*").test("apps/web/x")).toBe(false);
    expect(globToRegExp("./libs/**").test("libs/a/b")).toBe(true);
  });
  test("exportsTarget refuses shapes it does not model", () => {
    expect(exportsTarget({ ".": "./a.ts", import: "./b.ts" }, ".")).toBeNull(); // mixed keys
    expect(exportsTarget(["./a.ts"], ".")).toBeNull();
    expect(exportsTarget({ ".": null }, ".")).toBeNull();
    expect(exportsTarget({ ".": { types: { import: "./t.ts" } } }, ".")).toBe("./t.ts");
  });
});
