/**
 * The co-pilot's question card (HOW-126; docs/designs/feature-copilot.md "What the operator sees").
 *
 * At most ONE open question, at most 280px wide. On the canvas it is an overlay `note` beside the
 * first element the question is about (feature.tsx `copilotMarks`), with that element ringed — an
 * HTML node over the drawing, never a scene element (FCD-7). A question about the whole picture,
 * or whose element is no longer in the drawing, is the same card at the top of the co-pilot panel.
 *
 * It holds the question, a one-line box ("Answer in your words…"), **Send** (an answer: the typed
 * words) and **Skip**. I drew it and Show me arrive in B2; a look-again is a press of Question my
 * drawing. The completion message is a card with nothing to answer. Close hides the card only.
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

export function CopilotCard({ ask, thinking = false, stopped = null, sending = false, onSend, onSkip, onClose, where }: {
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
          <Input ref={input} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Answer in your words…" aria-label="Your answer" />
          <span className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onSkip} data-slot="copilot-skip">Skip</Button>
            <Button type="submit" size="sm" variant="outline" disabled={!typed.trim()} data-slot="copilot-send">Send</Button>
          </span>
        </form>
      ) : null}
    </section>
  );
}
