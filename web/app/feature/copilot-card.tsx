/**
 * The co-pilot's question card (HOW-126; docs/designs/feature-copilot.md "What the operator sees").
 *
 * At most ONE open question, at most 280px wide. On the canvas it is an overlay `note` beside the
 * first element the question is about (feature.tsx `copilotMarks`), with that element ringed — an
 * HTML node over the drawing, never a scene element (FCD-7). A question about the whole picture,
 * or whose element is no longer in the drawing, is the same card at the top of the co-pilot panel.
 *
 * It holds the question, a one-line box ("Answer in your words…"), **Send** (an answer: the typed
 * words) and **Skip**; a look-again is a press of Question my drawing. The completion message is a
 * card with nothing to answer. Close hides the card only.
 *
 * HOW-131 (B2) adds the two answers that are not words:
 *   - **I drew it** (CP-7): the answer is what changed in the drawing since the question. The
 *     page saves first and the SERVER writes the description; whatever is in the box travels as
 *     the typed part. A refusal ("Nothing changed in the drawing…") is shown here VERBATIM.
 *   - **Show me** (CP-8): the next turn may sketch. A sketch arrives as `ghost`: the card says
 *     what was sketched and offers **Accept** (the shapes become the operator's own, through the
 *     canvas) and **Dismiss**. A sketch pointing at something no longer in the drawing is not
 *     drawn, and the card says so.
 * Four actions wrap inside the 280px, and every one is a Button: reachable by Tab, no single key
 * (the canvas owns single keys while it has focus).
 *
 * WAITING IS A SPINNER, STOPPING IS SAID. While a turn runs the card shows a spinner and the
 * operator may keep drawing; `stopped` replaces it with "The co-pilot stopped" and a link to the
 * run — never an endless spinner.
 *
 * LAVENDER, NEVER AMBER. The operator asked for these questions; they are not "waiting on you"
 * (DESIGN.md rule 1). The accent is `--primary`, and no `--attention` token appears here.
 */
import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export const CARD_MAX_PX = 280;

export interface CardAsk {
  question: string;
  complete: boolean;
  seq: number;
}

/** HOW-131: the sketch that came with the standing question */
export interface CardGhost {
  /** "1 box, 2 arrows" */
  count: string;
  state: "open" | "accepted" | "dismissed";
  /** it points at something no longer in the drawing, so it is not drawn */
  broken: boolean;
}

export function CopilotCard({ ask, thinking = false, stopped = null, sending = false, onSend, onSkip, onDrew, onShowMe, ghost = null, ghostBusy = false, onAcceptGhost, onDismissGhost, error = null, onClose, where }: {
  /** the standing question; null while the first turn is still thinking */
  ask: CardAsk | null;
  /** a turn is running (or a press is on its way) */
  thinking?: boolean;
  /** the run to open when the co-pilot stopped answering; null while it has not */
  stopped?: { href: string } | null;
  /** an answer is on its way */
  sending?: boolean;
  onSend: (typed: string) => void;
  onSkip: () => void;
  /** HOW-131: I drew it — the words in the box, if any, go with the drawing */
  onDrew?: (typed: string) => void;
  /** HOW-131: Show me — ask for a sketch */
  onShowMe?: () => void;
  ghost?: CardGhost | null;
  /** an Accept or Dismiss is on its way */
  ghostBusy?: boolean;
  onAcceptGhost?: () => void;
  onDismissGhost?: () => void;
  /** the server's refusal of the last answer, in its own words */
  error?: string | null;
  onClose?: () => void;
  /** where the card is: pinned on the canvas, or at the top of the panel */
  where: "canvas" | "panel";
}) {
  const [typed, setTyped] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  // a new question is a fresh box
  useEffect(() => { setTyped(""); }, [ask?.seq]);
  const busy = thinking || sending;
  const send = () => { if (typed.trim() && !busy) onSend(typed.trim()); };

  return (
    <section
      aria-label="The co-pilot's question"
      data-slot="copilot-card"
      data-where={where}
      data-state={stopped ? "stopped" : busy ? "thinking" : ask?.complete ? "complete" : "asking"}
      style={{ maxWidth: CARD_MAX_PX }}
      className={cn(
        "flex w-full flex-col gap-2 rounded-[var(--radius)] border border-[var(--border-strong)] border-l-[3px] border-l-primary bg-card p-3 text-sm text-foreground",
        where === "canvas" && "w-[280px] shadow-[var(--float-shadow)]",
      )}
    >
      <div className="flex items-start gap-2">
        <Sparkles aria-hidden className="mt-0.5 size-3.5 shrink-0 text-primary" />
        <p className="m-0 min-w-0 flex-1 font-medium" data-slot="copilot-question">
          {stopped ? "The co-pilot stopped" : ask ? ask.question : "Looking at your drawing…"}
        </p>
        {onClose && (
          <Button variant="ghost" size="icon-sm" aria-label="Close the question (the co-pilot keeps it)" onClick={onClose} data-slot="copilot-close"><X /></Button>
        )}
      </div>
      {stopped ? (
        <div className="flex flex-col items-start gap-1 text-muted-foreground" data-slot="copilot-stopped">
          <p className="m-0">No new question arrived. Its run says why.</p>
          <a href={stopped.href} className="inline-flex min-h-6 items-center text-foreground underline underline-offset-2">Open the co-pilot's run</a>
        </div>
      ) : busy ? (
        <p className="m-0 inline-flex items-center gap-1.5 text-muted-foreground" role="status" data-slot="copilot-thinking">
          <LoaderCircle aria-hidden className="size-3.5 animate-spin" />Thinking. You can keep drawing.
        </p>
      ) : ask && !ask.complete ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => { e.preventDefault(); send(); }}
          data-slot="copilot-answer"
        >
          {ghost && ghost.state !== "dismissed" && (
            <div className="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-dashed border-primary p-2" data-slot="copilot-ghost-block" data-state={ghost.broken ? "broken" : ghost.state}>
              {ghost.state === "accepted" ? (
                <p className="m-0 text-muted-foreground">The sketch is in your drawing now. Bind its shapes like any other.</p>
              ) : ghost.broken ? (
                <>
                  <p className="m-0 text-muted-foreground">The sketch points at something that is no longer in the drawing, so it is not shown.</p>
                  <span className="flex flex-wrap justify-end gap-2">
                    <Button type="button" variant="ghost" size="sm" loading={ghostBusy} onClick={onDismissGhost} data-slot="copilot-ghost-dismiss">Dismiss</Button>
                  </span>
                </>
              ) : (
                <>
                  <p className="m-0 text-foreground">Sketched on your drawing: {ghost.count}. Nothing is added unless you accept it.</p>
                  <span className="flex flex-wrap justify-end gap-2">
                    <Button type="button" variant="ghost" size="sm" disabled={ghostBusy} onClick={onDismissGhost} data-slot="copilot-ghost-dismiss">Dismiss</Button>
                    <Button type="button" variant="outline" size="sm" loading={ghostBusy} onClick={onAcceptGhost} data-slot="copilot-ghost-accept">Accept</Button>
                  </span>
                </>
              )}
            </div>
          )}
          <Input ref={input} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Answer in your words…" aria-label="Your answer" />
          {error && <p className="m-0 text-foreground" role="alert" data-slot="copilot-error">{error}</p>}
          <span className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onSkip} data-slot="copilot-skip">Skip</Button>
            {onShowMe && <Button type="button" variant="ghost" size="sm" onClick={onShowMe} data-slot="copilot-show-me">Show me</Button>}
            {onDrew && <Button type="button" variant="outline" size="sm" onClick={() => onDrew(typed.trim())} data-slot="copilot-drew">I drew it</Button>}
            <Button type="submit" size="sm" variant="outline" disabled={!typed.trim()} data-slot="copilot-send">Send</Button>
          </span>
        </form>
      ) : null}
    </section>
  );
}
