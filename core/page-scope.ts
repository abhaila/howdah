/**
 * HOW-125 (D4): a page-scoped park is durable — its attention record exists, so nothing is
 * silent — but quiet: it is shown only on the page it belongs to. The raising graph declares
 * which park codes are page-scoped (GraphDef.pageScopedParks; only `awaiting-answer` can be),
 * the engine stamps `page_scoped: true` on the `attention-raised` event, and the record copies
 * it at raise.
 *
 * This is the ONE predicate. Every record reader (the OS notifier, the watchdog re-ring, the
 * Slack escalation, the inbox — which is the nav count, the browser Notification and the chime,
 * all fed by GET /api/attention) and every log-derived status (web/derive.ts: the Runs list, the
 * run page, the feature runs' rollup) asks it, so a new surface cannot invent its own rule.
 * Node-free and dependency-free: the browser can import it.
 */
export function isPageScoped(x: { page_scoped?: boolean } | null | undefined): boolean {
  return x?.page_scoped === true;
}
