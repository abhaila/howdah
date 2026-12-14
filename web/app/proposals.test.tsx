/**
 * Rejecting a revision (HOW-16 P1.4). Reject is the destructive verb on this screen — it
 * closes a draft and files the reason as feedback the reviser reads next time — so it
 * confirms through an AlertDialog with the reason typed inside it.
 *
 * What is pinned here is the failure path, because a modal confirmation gets it wrong by
 * default. The dialog is a native `<dialog>` opened with `showModal()`: it makes the rest of
 * the document inert and covers it with a `::backdrop`, and BOTH places a refusal is reported
 * — the inline `banner failed` and the aria-live toast region — render outside it. A dialog
 * left open across its own failure therefore reports nothing the operator can read or dismiss.
 * So it closes before the POST, and the typed reason survives a refusal so reopening does not
 * cost it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProposalView } from "../../prompts/proposals";
import { ProposalsScreen } from "./screens/proposals";
import { ToastProvider } from "./components/ui/toast";

let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;

const PROPOSAL: ProposalView = {
  id: "delivery.publish",
  file: "delivery.publish-v3.md",
  path: "reviser/proposals/delivery.publish-v3.md",
  base_version: 2,
  base_includes: undefined,
  fork: false,
  proposed_version: 3,
  status: "pending",
  body: "the proposed template",
  frontmatter: "",
  created: "2026-09-19T13:00:00.000Z",
  accepted_at: null,
  rejected_at: null,
  rejection_reason: null,
  diff: null,
  reflection: null,
  current_version: 2,
  stale: false,
  stale_reason: null,
  indirect_consumers: [],
  eval: { case: null, score: null, verdict: null, report: null, gate_problem: null, override_reason: null },
  feedback: [],
};

/** GET answers with the one pending proposal; every write answers with `write` */
function serve(write: { status: number; body: unknown }, proposal: ProposalView = PROPOSAL) {
  const posts: string[] = [];
  const bodies: unknown[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if ((init?.method ?? "GET") !== "GET") {
      posts.push(url);
      bodies.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)));
      return new Response(JSON.stringify(write.body), { status: write.status, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify([proposal]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { posts, bodies };
}

/**
 * HOW-68: below 1100px the split frame shows ONE pane, and with nothing selected that is the
 * list. These tests are about the proposal's own controls, so they run at a width where list
 * and detail sit side by side (happy-dom starts at 1024).
 */
const setWidth = (width: number) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height: 900 });

async function render(selected: string | null = null): Promise<HTMLElement> {
  setWidth(1440);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ToastProvider><ProposalsScreen selected={selected} /></ToastProvider>); });
  return host;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  setWidth(1024);
});

const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const reasonInput = (el: HTMLElement) => el.querySelector("dialog input") as HTMLInputElement;

async function openRejectWithReason(el: HTMLElement, reason: string) {
  await act(async () => button(el, "Reject")!.click());
  const input = reasonInput(el);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, reason);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("rejecting a revision", () => {
  test("the confirmation asks in the prompt's name and cannot be sent empty", async () => {
    serve({ status: 200, body: {} });
    const el = await render();
    await act(async () => button(el, "Reject")!.click());
    const dialog = el.querySelector("dialog")!;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.textContent).toContain("delivery.publish");
    expect(button(el, "Reject the revision")!.disabled).toBe(true); // no reason, no reject
  });

  test("a refused reject closes the dialog and keeps the reason for the retry", async () => {
    const { posts } = serve({ status: 409, body: { error: "delivery.publish proposal is already accepted" } });
    const el = await render();
    await openRejectWithReason(el, "the second paragraph is wrong");
    await act(async () => button(el, "Reject the revision")!.click());

    // the regression: the dialog stayed open over the banner and the toast, both of which
    // render outside it — inert behind its backdrop, and unreadable
    expect(el.querySelectorAll("dialog").length).toBe(0);
    expect(posts.length).toBe(1);
    // HOW-68: the refusal is an inline notice (`role="alert"`), no longer a full-bleed `.banner.failed`
    const refusal = el.querySelector('[data-slot="proposal-error"]')!;
    expect(refusal.getAttribute("role")).toBe("alert");
    expect(refusal.textContent).toContain("already accepted");
    expect(el.querySelector('[aria-live="polite"]')!.textContent).toContain("already accepted");
    // and the typed reason is not lost to a refusal
    await act(async () => button(el, "Reject")!.click());
    expect(reasonInput(el).value).toBe("the second paragraph is wrong");
  });

  test("an accepted reject closes the dialog, clears the reason and announces the outcome", async () => {
    const { posts } = serve({ status: 200, body: {} });
    const el = await render();
    await openRejectWithReason(el, "drops the refusal contract");
    await act(async () => button(el, "Reject the revision")!.click());
    expect(el.querySelectorAll("dialog").length).toBe(0);
    expect(posts[0]).toContain("/reject");
    expect(el.querySelectorAll('[data-slot="proposal-error"]').length).toBe(0);
    expect(el.querySelector('[aria-live="polite"]')!.textContent).toContain("the reviser reads your reason as feedback");
    await act(async () => button(el, "Reject")!.click());
    expect(reasonInput(el).value).toBe("");
  });
});

// a stale proposal used to show ONLY Re-draft — and one with no feedback to re-draft from could
// then never be closed. Accept stays off (accepting would drop whatever moved the base, D7).
describe("a stale proposal can still be closed", () => {
  test("Reject is offered beside Re-draft; Accept is not", async () => {
    serve({ status: 200, body: {} }, { ...PROPOSAL, stale: true, current_version: 3 });
    const el = await render();
    expect(button(el, "Reject")).toBeDefined();
    expect([...el.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Accept"))).toBe(false);
    expect([...el.querySelectorAll("button")].some((b) => b.textContent?.includes("Re-draft"))).toBe(true);
  });
});

// HOW-99: accept is held by the eval — no plain Accept, and the override needs a reason
describe("a proposal held by its eval", () => {
  const HELD: ProposalView = { ...PROPOSAL, eval: { ...PROPOSAL.eval, score: "DRY RUN (HOWDAH_STUB, no agent ran) — A 0/0 vs B 0/0 passed", verdict: "dry run only", gate_problem: "the stamped A/B is a DRY RUN (HOWDAH_STUB): no agent ran" } };

  test("offers no plain Accept; says why; the override cannot be sent without a reason", async () => {
    serve({ status: 200, body: { ok: true, version: 3 } }, HELD);
    const el = await render();
    expect([...el.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Accept as"))).toBe(false);
    expect(el.querySelector('[data-slot="proposal-eval-held"]')!.textContent).toContain("Accept is held by the eval: the stamped A/B is a DRY RUN");
    await act(async () => button(el, "Accept over the eval…")!.click());
    expect(el.querySelector("dialog")!.textContent).toContain("over its eval");
    expect(button(el, "Accept over the eval")!.disabled).toBe(true);
  });

  test("confirming with a reason posts it as override_eval", async () => {
    const { posts, bodies } = serve({ status: 200, body: { ok: true, version: 3 } }, HELD);
    const el = await render();
    await act(async () => button(el, "Accept over the eval…")!.click());
    const input = reasonInput(el);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "read the diff by hand");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(el, "Accept over the eval")!.click());
    expect(el.querySelectorAll("dialog").length).toBe(0);
    expect(posts).toEqual(["/api/proposals/delivery.publish-v3.md/accept"]);
    expect(bodies).toEqual([{ override_eval: "read the diff by hand" }]);
  });

  test("an accepted override is shown with its reason", async () => {
    serve({ status: 200, body: {} }, { ...PROPOSAL, status: "accepted", eval: { ...PROPOSAL.eval, override_reason: "read the diff by hand" } });
    const el = await render();
    expect(el.textContent).toContain("Accepted over its eval: “read the diff by hand”.");
  });
});

/** HOW-100: an accepted proposal shows outcomes by version over clean runs, with n and intervals */
describe("since accept", () => {
  const version = (v: number, extra: object) => ({
    version: v, accepted_at: null, runs: 0, pending: 0, clean_runs: 0, unknown: 0, intervened: 0,
    intervened_by: { steered: 0, jumped: 0, replied: 0, waived: 0, infrastructure: 0 },
    success: { k: 0, n: 0, ci95: null }, loops: { n: 0, mean: null, ci95: null }, cost: { n: 0, mean: null, ci95: null, median: null, partial: 0 },
    ...extra,
  });
  function serveWith(proposal: ProposalView, byVersion: unknown) {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const body = url.includes("/by-version") ? byVersion : [proposal];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  }

  test("each version from the base on, with n, the interval, and what was left out", async () => {
    serveWith({ ...PROPOSAL, status: "accepted", accepted_at: "2026-12-01T00:00:00Z", current_version: 3 }, {
      id: "delivery.publish",
      versions: [
        version(1, { runs: 9, clean_runs: 9, success: { k: 9, n: 9, ci95: [0.7, 1] } }),
        version(2, { runs: 4, clean_runs: 3, unknown: 1, success: { k: 2, n: 3, ci95: [0.21, 0.94] }, loops: { n: 3, mean: 0.67, ci95: [0, 1.33] } }),
        version(3, {
          accepted_at: "2026-12-01T00:00:00Z", runs: 5, clean_runs: 2, intervened: 2, pending: 1,
          intervened_by: { steered: 1, jumped: 0, replied: 1, waived: 0, infrastructure: 0 },
          success: { k: 2, n: 2, ci95: [0.34, 1] }, cost: { n: 1, mean: 0.5, ci95: [0.5, 0.5], median: 0.5, partial: 1 },
        }),
      ],
    });
    const el = await render("delivery.publish-v3.md");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const panel = el.querySelector('[data-slot="since-accept"]')!;
    expect(panel).toBeTruthy();
    const rows = [...panel.querySelectorAll('[data-slot="since-accept-version"]')].map((r) => r.textContent ?? "");
    expect(rows).toHaveLength(2); // v1 predates the base this proposal was drafted on
    expect(rows[0]).toContain("v2 — before it");
    expect(rows[0]).toContain("2/3 clean runs succeeded (95% CI 21%–94%)");
    expect(rows[0]).toContain("0.67 extra visits per run");
    expect(rows[0]).toContain("1 from before HOW-100, so unknown whether anyone intervened");
    expect(rows[1]).toContain("v3 — this proposal");
    expect(rows[1]).toContain("left out: 2 rescued (1 steered, 1 replied); 1 still running");
    expect(rows[1]).toContain("+1 with incomplete cost, not averaged in");
  });

  test("a pending proposal shows the current version as its baseline", async () => {
    serveWith(PROPOSAL, { id: "delivery.publish", versions: [version(2, { runs: 1, clean_runs: 1, success: { k: 1, n: 1, ci95: [0.21, 1] } })] });
    const el = await render("delivery.publish-v3.md");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(el.textContent).toContain("The version it would replace");
    expect(el.querySelector('[data-slot="since-accept-version"]')!.textContent).toContain("v2 — current");
  });
});
