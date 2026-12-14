/**
 * The installed binary's entrypoint — HOW-141. `install/build.ts` compiles THIS file, not
 * cli/main.ts, because the order matters: the embedded asset pack has to be on disk before
 * any module that reads an asset at import time is evaluated (map/version.ts hashes its own
 * sources when it loads), so the CLI is imported dynamically, after `ensureAssets`.
 *
 * `__internal <entry>` is how the binary starts itself as one of its helper programs (the
 * map CLI, claude's post-edit diagnostics hook, the QA browser's MCP server); in a checkout
 * each of those is its own script, and install/assets.ts `internalCommand` picks the form.
 */
// written by install/build.ts before the compile; absent in a plain checkout (install/embedded.d.ts types it)
import pack from "./.build/assets.pack" with { type: "file" };
import { ensureAssets, INTERNAL_VERB, type InternalEntry } from "./assets";

const argv = process.argv.slice(2);
// The two helpers claude starts read no asset, and they run with the AGENT's environment
// (HOW-80's allowlist), which may not carry the operator's HOWDAH_ASSETS_DIR: they must not
// unpack a second copy somewhere else on every edit.
const readsNoAssets = argv[0] === INTERNAL_VERB && (argv[1] === "diagnostics-hook" || argv[1] === "qa-browser-mcp");
if (!readsNoAssets) await ensureAssets(pack);

if (argv[0] === INTERNAL_VERB) {
  const entry = argv[1] as InternalEntry | undefined;
  const rest = argv.slice(2);
  if (entry === "map-cli") await (await import("../map/cli")).main(rest);
  else if (entry === "diagnostics-hook") await (await import("../engine/hooks/diagnostics")).main();
  else if (entry === "qa-browser-mcp") {
    await (await import("../engine/executors/qa-browser-mcp")).main(rest);
  } else {
    console.error(`unknown internal entry: ${entry ?? "(none)"}`);
    process.exit(1);
  }
} else {
  await (await import("../cli/main")).main(argv);
}
