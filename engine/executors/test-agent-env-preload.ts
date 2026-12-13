/**
 * HOW-80: agents get an environment ALLOWLIST (engine/executors/agent-env.ts), so the FAKE_*
 * switches the suite sets on `process.env` would no longer reach the fake harnesses. The suite
 * passes them the way an operator passes any extra name for one run: HOWDAH_AGENT_ENV_EXTRA.
 * A test that sets the variable itself still wins (`??=`).
 */
process.env.HOWDAH_AGENT_ENV_EXTRA ??= "FAKE_*";
