/**
 * HOW-81: the viewer API's write capability. The Origin guard (system-map 0.4) stops a
 * browser page forging a write, but a write with NO Origin is what the CLI, curl and tests
 * send — so a supervised agent could `curl` the same routes and approve its own ask, resolve
 * an effect, or set `editorCommand` and then `open-ide` it. Every write now has to carry this
 * token as `x-howdah-token`.
 *
 * It lives in `$HOWDAH_HOME/api-token`, mode 0600, and is REUSED when present, so a viewer tab
 * that was served the token survives a server restart. A non-browser client reads the file
 * (`readApiToken`); the viewer reads it from the shell page it was served (a `<meta>` only a
 * same-origin page can read — there is no CORS, and the Host guard blocks DNS rebinding).
 * The token is never put in an environment variable, so the HOW-80 agent allowlist cannot
 * hand it to an agent by name.
 */
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const API_TOKEN_HEADER = "x-howdah-token";
const TOKEN_SHAPE = /^[0-9a-f]{64}$/;

export const apiTokenPath = (home: string): string => join(home, "api-token");

/** the token in the file, or null when it is missing or not a token this module wrote */
export function readApiToken(home: string): string | null {
  const path = apiTokenPath(home);
  if (!existsSync(path)) return null;
  const token = readFileSync(path, "utf8").trim();
  return TOKEN_SHAPE.test(token) ? token : null;
}

/** reuse a valid token (re-tightening its mode), else write a fresh one atomically */
export function ensureApiToken(home: string): string {
  const path = apiTokenPath(home);
  const existing = readApiToken(home);
  if (existing) {
    chmodSync(path, 0o600);
    return existing;
  }
  const token = randomBytes(32).toString("hex");
  // a temp file created 0600 and renamed into place: a concurrent start never reads half a token
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
  // two starts racing both rename; whichever landed last is the token, so serve that one
  return readApiToken(home) ?? token;
}
