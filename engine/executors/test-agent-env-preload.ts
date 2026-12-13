/**
 * HOW-80: agents get an environment ALLOWLIST (engine/executors/agent-env.ts), so the FAKE_*
 * switches the suite sets on `process.env` would no longer reach the fake harnesses. The suite
 * passes them the way an operator passes any extra name for one run: HOWDAH_AGENT_ENV_EXTRA.
 * A test that sets the variable itself still wins (`??=`).
 */
process.env.HOWDAH_AGENT_ENV_EXTRA ??= "FAKE_*";

/**
 * HOW-86: reviewer independence asks which harnesses are logged in (a real `claude auth status`,
 * `codex login status`). The suite must neither spawn those nor depend on what THIS machine has
 * set up, so it declares none — reviewers stay on the author's harness unless a test says
 * otherwise (engine/executors/harness-failure.ts readyHarnesses reads this first).
 */
process.env.HOWDAH_READY_HARNESSES ??= "";
