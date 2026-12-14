/** types for the launcher, so install/release.test.ts can import it */
export const REPO: string;
export function targetFor(platform?: string, arch?: string): string;
export function cacheDir(env?: Record<string, string | undefined>, platform?: string): string;
export function readPackage(dir?: string): { version: string; checksums: Record<string, string> };
export interface LaunchOpts {
  env?: Record<string, string | undefined>;
  package?: { version: string; checksums: Record<string, string> };
  target?: string;
  cache?: string;
  log?: (line: string) => void;
}
export function ensureBinary(opts?: LaunchOpts): Promise<string>;
export function run(args: string[], opts?: LaunchOpts): Promise<number>;
