#!/usr/bin/env node
import { run } from "../lib/launcher.mjs";

run(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(`howdah: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
