/**
 * The Plan tab's side panel (HOW-114; docs/designs/feature-canvas.md FC-2, FC-3, FC-4, FCD-1,
 * FCD-3, FCD-12, R4, R17).
 *
 * Top to bottom, FCD-1's order: whether the picture can be approved (every blocking problem by
 * name — R17 — and "Unapproved changes" as a neutral line), the bound boxes, the links, the
 * decisions, and what can be done with the current selection. Nothing on the canvas needs the
 * mouse: every bound box is a row that selects and scrolls to its shape (FC-2), and binding is a
 * control acting on the selection — `B` from inside the canvas reaches it too.
 *
 * The verdict is computed HERE, live, over the drawing on screen, by the same core/feature.ts
 * functions the server runs inside the log lock before it accepts Approve — so the panel can
 * say what is wrong while the operator draws, and the route cannot disagree with it.
 *
 * A binding is a feature-log event, never something written into the drawing (R4): each write
 * first saves the drawing (the server binds only shapes in the latest SAVED scene), then posts.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link2, Pencil, Pin, Trash2, Unlink } from "lucide-react";
import { useListKeys } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { Row } from "@/components/ui/row";
import { Textarea } from "@/components/ui/textarea";
import { Truncate } from "@/components/ui/truncate";
import {
  approvalProblems, BOXABLE, boundText, latestRevision, linkLabel, resolvePicture, unapprovedChanges,
  type ApprovalProblem, type Decision, type Scene, type SceneElement,
} from "../../../core/feature";
import type { FeatureView } from "../../feature";
import { FieldError, Hint, Section } from "../screens/frame";
import type { CanvasApi } from "./excalidraw-host";
import { postFeature } from "./use-feature";

export interface PlanPanelProps {
  view: FeatureView;
  /** the drawing on screen, or null before the canvas has loaded (the server's verdict stands in) */
  scene: Scene | null;
  selection: readonly string[];
  api: CanvasApi | null;
  /** save the drawing now; resolves to the saved hash, or null when it could not be saved */
  flush: () => Promise<string | null>;
  onChanged: () => Promise<unknown>;
  /** bumped each time `B` is pressed */
  bindRequest: number;
  /** read-only: a closed feature */
  readOnly: boolean;
  /** a line that belongs at the top: the stale-save conflict, the kept copy */
  notice?: React.ReactNode;
}

/** the text Excalidraw bound inside a shape: what a new box is called by default */
export function labelOf(scene: Scene | null, id: string): string {
  return boundText(scene, id);
}

/** what the current selection can become: a box, a link, or nothing */
export function selectionAction(view: FeatureView, scene: Scene | null, selection: readonly string[]): { kind: "box"; el: SceneElement } | { kind: "link"; el: SceneElement; from: string; to: string } | { kind: "bound-link"; el: SceneElement } | { kind: "loose-link"; el: SceneElement } | null {
  if (selection.length !== 1 || !scene) return null;
  const el = scene.elements.find((e) => e.id === selection[0] && e.isDeleted !== true);
  if (!el) return null;
  if (BOXABLE.has(el.type) && !view.state.boxes.some((b) => b.element_id === el.id)) return { kind: "box", el };
  if (el.type === "arrow") {
    if (view.state.links.includes(el.id)) return { kind: "bound-link", el };
    const l = resolvePicture({ boxes: view.state.boxes, links: [el.id] }, scene).links[0]!;
    return l.state === "ok" ? { kind: "link", el, from: l.from!, to: l.to! } : { kind: "loose-link", el };
  }
  return null;
}

function ProblemList({ problems, onPick }: { problems: readonly ApprovalProblem[]; onPick: (p: ApprovalProblem) => void }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-slot="approval-problems">
      {problems.map((p, i) => (
        <li key={i} className="flex items-start gap-2 text-sm leading-5">
          <span className="min-w-0 flex-1 text-foreground">{p.message}</span>
          {(p.slug || p.element_id) && <Button variant="ghost" size="sm" onClick={() => onPick(p)} aria-label={`Show it on the drawing: ${p.message}`}>Show</Button>}
        </li>
      ))}
    </ul>
  );
}

export function PlanPanel({ view, scene, selection, api, flush, onChanged, bindRequest, readOnly, notice }: PlanPanelProps) {
  const { state } = view;
  // live over the drawing on screen once it is there; the server's verdict until then
  const picture = useMemo(() => (scene ? resolvePicture(state, scene) : view.picture), [scene, state, view.picture]);
  const problems = useMemo(() => (scene ? approvalProblems(state, scene, picture) : view.problems), [scene, state, picture, view.problems]);
  const unapproved = useMemo(() => (scene ? unapprovedChanges(state, picture) : view.unapproved), [scene, state, picture, view.unapproved]);
  const rev = latestRevision(state);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const select = (elementId: string) => { api?.select(elementId); api?.scrollTo(elementId); };
  const write = async (key: string, path: string, body: unknown, opts: { save?: boolean } = {}) => {
    setBusy(key); setError(null);
    try {
      if (opts.save) {
        const saved = await flush();
        if (saved === null) { setError("The drawing could not be saved, so nothing was bound. Save it, then try again."); return false; }
      }
      const r = await postFeature(view.id, path, body);
      if (!r.ok) { setError(r.error); return false; }
      await onChanged();
      return true;
    } finally {
      setBusy(null);
    }
  };

  // ---- bound boxes: one keyboard list that selects on the canvas (FC-2)
  const [selBox, setSelBox] = useState<string | null>(null);
  const boxKeys = useListKeys({
    ids: picture.boxes.map((b) => b.slug), selected: selBox, name: "bound box",
    onSelect: (slug) => { setSelBox(slug); const b = picture.boxes.find((x) => x.slug === slug); if (b && b.state === "in-drawing") select(b.element_id); },
  });
  const [renaming, setRenaming] = useState<{ slug: string; name: string } | null>(null);
  const selectedBox = picture.boxes.find((b) => b.slug === selBox) ?? null;

  // ---- the selection
  const action = selectionAction(view, scene, selection);
  const [boxName, setBoxName] = useState("");
  const nameRef = useRef<HTMLInputElement | null>(null);
  const actionKey = action ? `${action.kind}:${action.el.id}` : "";
  useEffect(() => { if (action?.kind === "box") setBoxName(labelOf(scene, action.el.id)); }, [actionKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // B, from the canvas or anywhere on Plan: bind what is selected
  const firstRequest = useRef(bindRequest);
  useEffect(() => {
    if (bindRequest === firstRequest.current || readOnly) return;
    if (action?.kind === "box") { nameRef.current?.focus(); nameRef.current?.select(); }
    else if (action?.kind === "link") void write("link", "/links", { element_id: action.el.id }, { save: true });
  }, [bindRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  const reattachTarget = action?.kind === "box" ? action.el.id : null;

  // ---- decisions
  const [draft, setDraft] = useState<{ id: string | null; text: string; tradeoff: string; boxes: string[] } | null>(null);
  const editing = (d: Decision) => setDraft({ id: d.id, text: d.text, tradeoff: d.tradeoff, boxes: [...d.boxes] });
  const boxName_ = (slug: string) => state.boxes.find((b) => b.slug === slug)?.name ?? `${slug} (unbound)`;

  const empty = (scene?.elements.length ?? (view.latestScene ? 1 : 0)) === 0;
  return (
    <div className="flex flex-col gap-6" data-slot="plan-panel">
      {notice}
      {error && <FieldError>{error}</FieldError>}

      {/* HOW-116 (ticket comment): a disabled Approve at 1024px opens the drawer HERE */}
      <div data-slot="approval-section" className="scroll-mt-4">
      <Section title={rev ? `Revision ${rev.revision + 1}` : "Approval"}>
        {readOnly ? (
          <Hint>This feature is closed. Reopen it from More to change the drawing.</Hint>
        ) : view.sceneError && scene === null ? (
          <Hint>The latest drawing cannot be read, so there is nothing to approve. Open the previous drawing to carry on from it; your next save replaces the damaged one.</Hint>
        ) : problems.length > 0 ? (
          <>
            <Hint>Approve is blocked until each of these is fixed:</Hint>
            <ProblemList problems={problems} onPick={(p) => {
              const b = p.slug ? picture.boxes.find((x) => x.slug === p.slug) : undefined;
              if (b) { setSelBox(b.slug); boxKeys.ref.current?.querySelector<HTMLElement>(`[data-box="${b.slug}"]`)?.focus(); }
              else if (p.element_id) select(p.element_id);
            }} />
          </>
        ) : rev && unapproved.length === 0 ? (
          <Hint>Revision {rev.revision} is approved and the bound boxes and links have not changed since.</Hint>
        ) : (
          <Hint>{rev ? `Ready to approve revision ${rev.revision + 1}.` : "Ready to approve revision 1."} Approving freezes the bound boxes and links.</Hint>
        )}
        {unapproved.length > 0 && (
          <div className="flex flex-col gap-1" data-slot="unapproved">
            <p className="m-0 text-sm text-muted-foreground">Unapproved changes</p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm text-muted-foreground">
              {unapproved.map((c, i) => <li key={i}>{c.message}</li>)}
            </ul>
          </div>
        )}
      </Section>
      </div>

      {!readOnly && action && (
        <Section title="Selection">
          {action.kind === "box" ? (
            <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); if (boxName.trim()) void write("bind", "/boxes", { element_id: action.el.id, name: boxName.trim() }, { save: true }).then((ok) => { if (ok) setBoxName(""); }); }}>
              <Label>Box name<Input ref={nameRef} value={boxName} onChange={(e) => setBoxName(e.target.value)} placeholder="Billing API" /></Label>
              <Button type="submit" disabled={!boxName.trim()} loading={busy === "bind"} className="self-start"><Pin aria-hidden />Bind as box<Kbd keys="b" decorative /></Button>
            </form>
          ) : action.kind === "link" ? (
            <div className="flex flex-col gap-2">
              <Hint>This arrow joins {linkLabel(state, action)}.</Hint>
              <Button onClick={() => void write("link", "/links", { element_id: action.el.id }, { save: true })} loading={busy === "link"} className="self-start"><Link2 aria-hidden />Bind as link<Kbd keys="b" decorative /></Button>
            </div>
          ) : action.kind === "loose-link" ? (
            <Hint>To bind this arrow as a link, attach both of its ends to bound boxes.</Hint>
          ) : (
            <Hint>This arrow is a bound link.</Hint>
          )}
        </Section>
      )}

      <Section title="Bound boxes" count={picture.boxes.length}>
        {picture.boxes.length === 0 ? (
          <Hint>{empty ? "Draw a shape, select it, then Bind as box (B)." : "Select a shape on the drawing, then Bind as box (B). Unbound shapes are decoration."}</Hint>
        ) : (
          <>
            {/* ONE tab stop: J/K and the arrows move through the rows, each selecting its shape */}
            <div ref={boxKeys.ref} onKeyDown={boxKeys.onKeyDown} role="list" aria-label="Bound boxes" className="flex flex-col">
              {picture.boxes.map((b) => (
                <div role="listitem" key={b.slug} className="border-b border-border py-0.5">
                  <Row className="flex min-h-8 w-full min-w-0 items-center gap-2 px-2 text-left text-sm" selected={selBox === b.slug} onClick={() => { setSelBox(b.slug); if (b.state === "in-drawing") select(b.element_id); }} aria-label={`${b.name}${b.state === "missing" ? ", bound box not in the drawing" : ""}: show it on the drawing`} data-testid={`box-${b.slug}`}>
                    <span data-box={b.slug} className="flex min-w-0 flex-1 flex-col">
                      <Truncate className="font-medium text-foreground">{b.name}</Truncate>
                      {b.state === "missing" && <span className="text-xs text-muted-foreground">Bound box not in the drawing</span>}
                    </span>
                  </Row>
                </div>
              ))}
            </div>
            {/* what can be done to the selected box: beside the list, not inside it, so the list stays one stop */}
            {!readOnly && selectedBox && (renaming?.slug === selectedBox.slug ? (
              <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void write("rename", `/boxes/${encodeURIComponent(selectedBox.slug)}`, { rename: renaming.name }).then((ok) => { if (ok) setRenaming(null); }); }}>
                <Label className="min-w-0 flex-1">New name<Input autoFocus value={renaming.name} onChange={(e) => setRenaming({ slug: selectedBox.slug, name: e.target.value })} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setRenaming(null); } }} /></Label>
                <Button type="submit" size="sm" disabled={!renaming.name.trim()} loading={busy === "rename"}>Save</Button>
                <Button variant="ghost" size="sm" onClick={() => setRenaming(null)}>Cancel</Button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-1" data-slot="box-actions" aria-label={`${selectedBox.name}: actions`} role="group">
                <Button variant="ghost" size="sm" onClick={() => setRenaming({ slug: selectedBox.slug, name: selectedBox.name })}><Pencil aria-hidden />Rename</Button>
                <Button variant="ghost" size="sm" onClick={() => void write("unbind", `/boxes/${encodeURIComponent(selectedBox.slug)}`, { unbind: true }).then((ok) => { if (ok) setSelBox(null); })}><Unlink aria-hidden />Unbind</Button>
                {selectedBox.state === "missing" && (
                  <Button variant="ghost" size="sm" disabled={!reattachTarget} loading={busy === "reattach"} onClick={() => reattachTarget && void write("reattach", `/boxes/${encodeURIComponent(selectedBox.slug)}`, { reattach: reattachTarget }, { save: true })}>
                    {reattachTarget ? "Re-attach to the selected shape" : "Re-attach: select a shape first"}
                  </Button>
                )}
              </div>
            ))}
          </>
        )}
      </Section>

      <Section title="Links" count={picture.links.length}>
        {picture.links.length === 0 ? (
          <Hint>Draw an arrow between two bound boxes, select it, then Bind as link.</Hint>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0" aria-label="Links">
            {picture.links.map((l) => {
              const problem = l.state === "ok" ? null : l.state === "missing-arrow" ? "Arrow not in the drawing" : l.state === "loose-end" ? "An end is attached to nothing" : "An end is on an unbound shape";
              return (
                <li key={l.element_id} className="flex items-center gap-1 border-b border-border py-1">
                  <Row className="flex min-h-8 min-w-0 flex-1 items-center px-2 text-sm" onClick={() => { if (l.state !== "missing-arrow") select(l.element_id); }} aria-label={`Link ${linkLabel(state, l)}${problem ? `, ${problem}` : ""}: show it on the drawing`}>
                    <span className="flex min-w-0 flex-col">
                      <Truncate className="text-foreground">{linkLabel(state, l)}</Truncate>
                      {problem && <span className="text-xs text-muted-foreground">{problem}</span>}
                    </span>
                  </Row>
                  {!readOnly && <Button variant="ghost" size="icon-sm" aria-label={`Unbind the link ${linkLabel(state, l)}`} onClick={() => void write("unlink", `/links/${encodeURIComponent(l.element_id)}/unbind`, {})}><Unlink /></Button>}
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title="Decisions" count={state.decisions.length}>
        {state.decisions.length === 0 && !draft && <Hint>Pin a decision and its trade-off to the boxes it is about.</Hint>}
        {state.decisions.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Decisions">
            {state.decisions.map((d) => (
              <li key={d.id} className="flex flex-col gap-1 border-b border-border pb-2 text-sm">
                <span className="text-foreground">{d.text}</span>
                {d.tradeoff && <span className="text-muted-foreground">Trade-off: {d.tradeoff}</span>}
                {d.boxes.length > 0 && <span className="text-xs text-muted-foreground">On {d.boxes.map(boxName_).join(", ")}</span>}
                {!readOnly && (
                  <span className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => editing(d)}><Pencil aria-hidden />Edit</Button>
                    <Button variant="ghost" size="sm" onClick={() => void write("remove", `/decisions/${encodeURIComponent(d.id)}`, { remove: true })}><Trash2 aria-hidden />Remove</Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {!readOnly && (draft ? (
          <form className="flex flex-col gap-2" data-slot="decision-form" onSubmit={(e) => {
            e.preventDefault();
            const body = { text: draft.text, tradeoff: draft.tradeoff, boxes: draft.boxes };
            void write("decision", draft.id ? `/decisions/${encodeURIComponent(draft.id)}` : "/decisions", body).then((ok) => { if (ok) setDraft(null); });
          }}>
            <Label>Decision<Textarea rows={2} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} placeholder="Queue invoices on SQS" /></Label>
            <Label>Trade-off<Input value={draft.tradeoff} onChange={(e) => setDraft({ ...draft, tradeoff: e.target.value })} placeholder="Managed, but ties us to AWS" /></Label>
            {state.boxes.length > 0 && (
              <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
                <legend className="mb-1 p-0 text-xs font-semibold text-muted-foreground">Boxes it is about</legend>
                {state.boxes.map((b) => (
                  <Checkbox key={b.slug} label={b.name} checked={draft.boxes.includes(b.slug)} onChange={(e) => setDraft({ ...draft, boxes: e.target.checked ? [...draft.boxes, b.slug] : draft.boxes.filter((s) => s !== b.slug) })} />
                ))}
              </fieldset>
            )}
            <span className="flex gap-2">
              <Button type="submit" size="sm" disabled={!draft.text.trim()} loading={busy === "decision"}>{draft.id ? "Save decision" : "Pin decision"}</Button>
              <Button variant="ghost" size="sm" onClick={() => setDraft(null)}>Cancel</Button>
            </span>
          </form>
        ) : (
          <Button variant="outline" size="sm" className="self-start" onClick={() => setDraft({ id: null, text: "", tradeoff: "", boxes: selBox ? [selBox] : [] })}><Pin aria-hidden />Pin a decision</Button>
        ))}
      </Section>
    </div>
  );
}
