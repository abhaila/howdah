/**
 * FC-7: a feature's decisions, with the approved picture, as one markdown ADR (HOW-116, T13;
 * docs/designs/feature-canvas.md FC-7, FCD-7).
 *
 * NODE-FREE and deterministic, like core/feature.ts: the browser builds the file it downloads
 * from the view it already holds, and core/feature-adr.test.ts pins the output byte for byte
 * against core/fixtures/feature-adr.golden.md. Nothing is read from a clock — the approval date
 * is the revision's own `at`.
 *
 * The picture is NOT embedded: it is Excalidraw's own PNG of the bare approved drawing (FCD-7:
 * "PNG export is the bare drawing by default"), downloaded beside this file, and referenced by
 * its file name so the pair pastes into Notion as one page.
 *
 * Every decision says which boxes it applies to, by the name each box had on the APPROVED
 * drawing. A decision pinned to no box applies to "the whole feature"; a box unbound since the
 * approval is named with "(not on the approved drawing)" rather than silently dropped.
 */
import type { FeatureState, Revision } from "./feature";

export interface FeatureAdrInput {
  state: Pick<FeatureState, "name" | "goal" | "workspaces" | "boxes" | "decisions">;
  revision: Pick<Revision, "revision" | "boxes" | "at">;
  /** the PNG's file name, as downloaded beside the markdown */
  pictureFile: string;
}

/** the ADR's file names for a feature and revision: `<id>-adr.md` and `<id>-revision-N.png` */
export const adrFiles = (featureId: string, revision: number) => ({ markdown: `${featureId}-adr.md`, picture: `${featureId}-revision-${revision}.png` });

/** "2026-12-13" from an ISO time; the raw text when it is not one */
const day = (iso: string) => (/^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : iso);

/** one line of text, so a newline in an operator's words cannot break a heading */
const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();

export function featureAdr({ state, revision, pictureFile }: FeatureAdrInput): string {
  const approvedName = new Map(revision.boxes.map((b) => [b.slug, b.name]));
  const currentName = new Map(state.boxes.map((b) => [b.slug, b.name]));
  const appliesTo = (boxes: readonly string[]) => {
    if (boxes.length === 0) return "the whole feature";
    return boxes.map((slug) => approvedName.get(slug) ?? `${currentName.get(slug) ?? slug} (not on the approved drawing)`).join(", ");
  };
  const lines: string[] = [
    `# ${oneLine(state.name)}`,
    "",
    `**Status:** Accepted, revision ${revision.revision}, approved ${day(revision.at)}`,
    "",
    "## Context",
    "",
    state.goal.trim(),
    "",
    `Workspaces: ${state.workspaces.join(", ")}`,
    "",
    "## The picture",
    "",
    `![${oneLine(state.name)}, revision ${revision.revision}](${pictureFile})`,
    "",
    `Boxes on the approved drawing: ${revision.boxes.map((b) => b.name).join(", ") || "none"}`,
    "",
    "## Decisions",
    "",
  ];
  if (state.decisions.length === 0) lines.push("No decisions were pinned to this feature.", "");
  for (const d of state.decisions) {
    lines.push(`### ${oneLine(d.text)}`, "", `**Applies to:** ${appliesTo(d.boxes)}`, "");
    if (d.tradeoff.trim()) lines.push(`**Trade-off:** ${d.tradeoff.trim()}`, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
