/**
 * HOW-120: the one way a launched run gets a fresh id. It used to be `<graph>-<base36 time>`,
 * built separately in the CLI (`run` with no `--id`) and the viewer's launch routes, so two runs
 * of one graph started in the same millisecond got the same id: the second was refused by the
 * runner lock / the #71 already-started guard, or wrote into the first run's directory.
 *
 * A random base36 suffix makes ids distinct without coordination. That matters because the
 * viewer picks the id BEFORE it spawns the CLI and returns it to the browser (202 `{id}`), so a
 * create-then-retry inside the CLI would make the returned id wrong. The time part stays first,
 * so ids still sort roughly by launch time; every character is path-safe, because the id is the
 * run dir, the worktree dir and the `howdah/<run-id>` branch. ~60M suffixes per millisecond makes
 * a clash negligible, and one would still fail safe on the guards above.
 *
 * Deterministic ids (runs:launch children `<parent>--<slice>`, feature plans
 * `feature--<id>--r<rev>`, the co-pilot) are NOT made here: they are identity by design and
 * arrive at the CLI as an explicit `--id`.
 *
 * Dependency-free on purpose, like core/run-name.ts: the browser bundle may import it.
 */

const SUFFIX_LENGTH = 5;

/** SUFFIX_LENGTH base36 characters from the platform CSPRNG (bun and the browser alike) */
export function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SUFFIX_LENGTH));
  let out = "";
  for (const b of bytes) out += (b % 36).toString(36);
  return out;
}

export function newRunId(graph: string, now: number = Date.now(), suffix: () => string = randomSuffix): string {
  return `${graph}-${now.toString(36)}-${suffix()}`;
}
