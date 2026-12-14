#!/usr/bin/env bun
/**
 * Stage the npm package — HOW-141. The repository keeps the launcher's TEMPLATE
 * (install/npm/); what is published is a copy with the release's version and the sha256 of
 * each tarball stamped in, so a launcher can only ever run the binaries built with it.
 *
 *   bun install/npm/stage.ts --checksums dist/checksums.txt [--version 1.2.3] --out dist/npm
 *   (cd dist/npm && npm publish)
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseArgs, tarballName } from "../formula";
import { TARGETS, type Target } from "../build";

const HERE = import.meta.dir;

export function stagePackage(opts: { out: string; version: string; checksums: Record<Target, string> }): void {
  rmSync(opts.out, { recursive: true, force: true });
  mkdirSync(opts.out, { recursive: true });
  for (const part of ["bin", "lib", "README.md"]) cpSync(join(HERE, part), join(opts.out, part), { recursive: true });
  const license = join(HERE, "..", "..", "LICENSE");
  if (existsSync(license)) cpSync(license, join(opts.out, "LICENSE"));
  const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(opts.out, "package.json"), JSON.stringify({ ...pkg, version: opts.version }, null, 2) + "\n");
  const sums = Object.fromEntries(TARGETS.map((t) => [tarballName(t), opts.checksums[t]]));
  writeFileSync(join(opts.out, "checksums.json"), JSON.stringify(sums, null, 2) + "\n");
}

if (import.meta.main) {
  try {
    const { checksums, version, rest } = releaseArgs(process.argv.slice(2));
    const at = rest.indexOf("--out");
    const out = at >= 0 ? rest[at + 1] : undefined;
    if (!out) throw new Error("--out <dir> is required");
    stagePackage({ out, version, checksums });
    console.log(`staged howdah@${version} in ${out}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
