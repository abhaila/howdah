/**
 * Separator — shadcn/ui `separator` on `@base-ui/react/separator` (HOW-27; it was a bare
 * `<div aria-hidden>` since HOW-16 P1.3, when @radix-ui/react-separator was dropped).
 *
 * The primitive contributes `role="separator"` and an `orientation` prop, and BOTH are kept
 * here rather than suppressed: the reason HOW-16 dropped them was the dependency, not the
 * semantics, and a run view that draws rules between sections is better off announcing them.
 * `orientation` defaults to horizontal, which is still the only one this app draws.
 *
 * It is used: the graph builder's compact palette (`builder/palette.tsx`) rules the naming
 * control off from the step kinds with it, and the gallery shows it. HOW-28 asked whether it
 * was dead code to delete; by then it had that consumer, and every hairline in `howdah.css` is
 * a border on an element with content (a tab strip, a chat head, a row), never a standalone
 * divider, so none was cleanly replaceable by it either. Kept, deliberately.
 */
import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
import { cn } from "@/lib/utils";

export function Separator({
  className,
  orientation = "horizontal",
  ...props
}: SeparatorPrimitive.Props) {
  return (
    <SeparatorPrimitive
      data-slot="separator"
      orientation={orientation}
      className={cn(
        "shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch",
        className,
      )}
      {...props}
    />
  );
}
