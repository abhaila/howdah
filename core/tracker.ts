/**
 * HOW-143: the issue tracker is optional — `linear`, `github` (GitHub Issues, through `gh`) or
 * `none` (the run's goal is the ticket; nothing is filed). It is a setting of the REPO workspace
 * (config/config.ts `trackerFor`), and it reaches a prompt as CONTEXT, never as a suffix:
 * `create_worktree` publishes three sticky text keys and each prompt wraps what it says about a
 * tracker in `{{#if context.tracker.<name>}}`.
 *
 * Three keys rather than one, because the template's `{{#if}}` has no `else` and tests only
 * "non-empty": exactly one key holds the tracker's name and the other two are "", so a three-way
 * choice is three blocks. A step declares only the keys its prompt names.
 *
 * Node-free: core/graph-spec.ts lists the keys among what a worktree `create` step may publish,
 * and the browser bundle imports that module.
 */
export type Tracker = "linear" | "github" | "none";
export const TRACKERS: readonly Tracker[] = ["linear", "github", "none"];
export const isTracker = (v: unknown): v is Tracker => typeof v === "string" && (TRACKERS as readonly string[]).includes(v);

/** the context key that is non-empty when the workspace's tracker is `t` */
export const trackerKey = (t: Tracker): `tracker.${Tracker}` => `tracker.${t}`;
export const TRACKER_KEYS = ["tracker.linear", "tracker.github", "tracker.none"] as const;
export const TRACKER_NONE_KEY = "tracker.none";

/** all three keys for one tracker: its own holds its name, the other two are "" */
export function trackerFacts(t: Tracker): Record<(typeof TRACKER_KEYS)[number], string> {
  return { "tracker.linear": t === "linear" ? t : "", "tracker.github": t === "github" ? t : "", "tracker.none": t === "none" ? t : "" };
}
