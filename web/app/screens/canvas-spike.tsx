/**
 * `/dev/canvas` — the Excalidraw spike (HOW-110, S1 of HOW-109; docs/designs/feature-canvas-s1.md).
 *
 * A developer route, like `/dev/components`: not in the rail, reached from the palette
 * ("Excalidraw spike") or by its address, and shot by tools/visual. It exists to prove FC-2's
 * admission conditions on the real component before phase 1 builds on it.
 *
 * Three things happen here and nowhere else, each because doing it anywhere else would make
 * every other screen pay:
 *
 *   - the canvas host is loaded BY URL from /canvas/excalidraw-host.js, a bundle `buildApp`
 *     builds separately from the app (FC-2). The specifier is a variable so the bundler leaves
 *     it alone; only the module's TYPE is imported, and that is erased. Before loading it, the
 *     app's React, ReactDOM and JSX runtimes are published on `globalThis.__howdahHost`, which
 *     the host build's shim reads — one React, not two — and the app's own primitives go in
 *     the `host` prop (feature/excalidraw-host.tsx says why);
 *   - Excalidraw's stylesheet and Howdah's restyle of it are LINKED on mount and removed on
 *     unmount — imported from JS, Bun would merge them into the entry's app.css;
 *   - `window.EXCALIDRAW_ASSET_PATH` points the font loader at the self-hosted copy under
 *     /excalidraw/, set before the module loads, so no font is fetched from a CDN.
 *
 * Composes only primitives and Tailwind utilities, as the gallery does.
 */
import React, { lazy, Suspense, useEffect, useState } from "react";
import ReactDOM from "react-dom";
import * as jsxRuntime from "react/jsx-runtime";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import { useDocumentTitle } from "@/lib/page";
import { isBoundChord, isTextEntry, useShortcuts } from "@/lib/shortcuts";
import { LoadingBlock } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { StatusGlyph } from "../status";
import type { CanvasHost } from "../feature/excalidraw-host";
import { ScreenHeader } from "./frame";

/** where buildApp writes the host bundle; a variable, so Bun does not try to resolve it */
const HOST_URL: string = "/canvas/excalidraw-host.js";

/** the app's own modules, by the specifier the host build's shim maps (server.ts `HOST_SHARED`) */
function publishShared(): void {
  (globalThis as { __howdahHost?: Record<string, unknown> }).__howdahHost = {
    react: React,
    "react-dom": ReactDOM,
    "react/jsx-runtime": jsxRuntime,
    "react/jsx-dev-runtime": jsxDevRuntime,
  };
}

const FeatureCanvas = lazy(async (): Promise<typeof import("../feature/excalidraw-host")> => {
  publishShared();
  return import(HOST_URL);
});

const HOST: CanvasHost = { Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry };

/** the static sheets the canvas needs, in cascade order: Excalidraw's own, then Howdah's restyle */
export const CANVAS_SHEETS = ["/excalidraw/index.css", "/feature-canvas.css"] as const;

/** link the sheets; resolve once both have loaded, so the canvas never paints unstyled */
function useCanvasSheets(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    (window as unknown as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = "/excalidraw/";
    const links = CANVAS_SHEETS.map((href) => {
      const l = document.createElement("link");
      l.rel = "stylesheet";
      l.href = href;
      l.dataset.canvasSheet = "";
      document.head.appendChild(l);
      return new Promise<HTMLLinkElement>((done) => { l.onload = l.onerror = () => done(l); });
    });
    let live = true;
    void Promise.all(links).then(() => { if (live) setReady(true); });
    return () => {
      live = false;
      for (const l of document.head.querySelectorAll("link[data-canvas-sheet]")) l.remove();
    };
  }, []);
  return ready;
}

export function CanvasSpike() {
  useDocumentTitle("Excalidraw spike");
  const ready = useCanvasSheets();
  // FC-2/FCD-12: listed, handled elsewhere — the ? sheet has to say what Esc and single keys do here
  useShortcuts([
    { id: "canvas.keys", scope: "Feature drawing", label: "Commands, even while the drawing has focus (its single keys are its own)", keys: "mod+k", passive: true },
    { id: "canvas.escape", scope: "Feature drawing", label: "Step out: text editing, then selection, then tool, then the drawing", keys: "escape", passive: true },
    { id: "canvas.tab", scope: "Feature drawing", label: "Leave the drawing", keys: "tab", passive: true },
  ]);
  return (
    <div data-screen="canvas-spike" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ScreenHeader title="Excalidraw spike" description="HOW-110: the real Excalidraw component, lazily loaded, trimmed and restyled." />
      {ready ? (
        <Suspense fallback={<LoadingBlock label="Loading the drawing" className="p-6" />}>
          <FeatureCanvas host={HOST} />
        </Suspense>
      ) : <LoadingBlock label="Loading the drawing" className="p-6" />}
    </div>
  );
}
