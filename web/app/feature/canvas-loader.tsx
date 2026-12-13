/**
 * The ONE door to the canvas host (HOW-114; moved here from S1's `/dev/canvas` route,
 * screens/canvas-spike.tsx, which HOW-114 retired — docs/designs/feature-canvas-s1.md).
 *
 * Three things happen here and nowhere else, each because doing it anywhere else would make
 * every other screen pay (FC-2):
 *
 *   - the canvas host is loaded BY URL from /canvas/excalidraw-host.js, a bundle `buildApp`
 *     builds separately from the app. The specifier is a variable so the bundler leaves it
 *     alone; only the module's TYPE is imported, and that is erased. Before loading it, the
 *     app's React, ReactDOM and JSX runtimes are published on `globalThis.__howdahHost`, which
 *     the host build's shim reads — one React, not two — and the app's own primitives go in
 *     the `host` prop (feature/excalidraw-host.tsx says why);
 *   - Excalidraw's stylesheet and Howdah's restyle of it are LINKED on mount and removed on
 *     unmount — imported from JS, Bun would merge them into the entry's app.css;
 *   - `window.EXCALIDRAW_ASSET_PATH` points the font loader at the self-hosted copy under
 *     /excalidraw/, set before the module loads, so no font is fetched from a CDN.
 *
 * FCD-3's "chunk failed" row is owned HERE: `web/app` has no error boundary, so a `React.lazy`
 * whose import rejected would throw into the tree and blank the page. The import is done by
 * hand instead, its failure is state, and Retry asks again under a fresh URL (a browser keeps a
 * failed module's entry in its module map, so the same URL would fail again without asking).
 */
import React, { useCallback, useEffect, useState } from "react";
import ReactDOM from "react-dom";
import * as jsxRuntime from "react/jsx-runtime";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import { RotateCw } from "lucide-react";
import { isBoundChord, isTextEntry } from "@/lib/shortcuts";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusGlyph } from "../status";
import type { CanvasHost, FeatureCanvasProps } from "./excalidraw-host";

/** where buildApp writes the host bundle; a variable, so Bun does not try to resolve it */
export const HOST_URL: string = "/canvas/excalidraw-host.js";

/** the static sheets the canvas needs, in cascade order: Excalidraw's own, then Howdah's restyle */
export const CANVAS_SHEETS = ["/excalidraw/index.css", "/feature-canvas.css"] as const;

/** the app's own modules, by the specifier the host build's shim maps (server.ts `HOST_SHARED`) */
function publishShared(): void {
  (globalThis as { __howdahHost?: Record<string, unknown> }).__howdahHost = {
    react: React,
    "react-dom": ReactDOM,
    "react/jsx-runtime": jsxRuntime,
    "react/jsx-dev-runtime": jsxDevRuntime,
  };
}

const HOST: CanvasHost = { Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry };

type CanvasComponent = React.ComponentType<FeatureCanvasProps>;
/** the loaded module, kept for the page's life: a second Feature page does not load it again */
let loaded: CanvasComponent | null = null;

/** test seam: load something else (the component tests have no host bundle to fetch) */
export type HostImporter = (url: string) => Promise<{ default: CanvasComponent }>;
const defaultImporter: HostImporter = (url) => import(url);

/** link the sheets; resolve once both have loaded, so the canvas never paints unstyled */
function useCanvasSheets(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    (window as unknown as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = "/excalidraw/";
    const links = CANVAS_SHEETS.map((href) => {
      const existing = document.head.querySelector<HTMLLinkElement>(`link[data-canvas-sheet][href="${href}"]`);
      if (existing) return Promise.resolve(existing);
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

/** FCD-3 "Loading": a skeleton in the canvas's shape — a toolbar strip, then the drawing area */
export function CanvasSkeleton() {
  return (
    <div data-slot="canvas-loading" role="status" aria-busy="true" aria-live="polite" className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3">
      <span className="sr-only">Loading the drawing</span>
      <Skeleton className="h-10 w-[min(420px,80%)] self-center" />
      <Skeleton className="min-h-0 flex-1" />
    </div>
  );
}

/**
 * The canvas, or what stands in for it while it loads or after it failed to. Props go straight
 * to the host (`host` is added here). `importer` is for tests.
 */
export function CanvasLoader({ importer = defaultImporter, ...props }: Omit<FeatureCanvasProps, "host"> & { importer?: HostImporter }) {
  const sheets = useCanvasSheets();
  const [Comp, setComp] = useState<CanvasComponent | null>(() => loaded);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (Comp) return;
    let live = true;
    publishShared();
    importer(attempt === 0 ? HOST_URL : `${HOST_URL}?retry=${attempt}`)
      .then((m) => { if (!live) return; loaded = m.default; setComp(() => m.default); setFailed(null); })
      .catch((err: unknown) => { if (live) setFailed(err instanceof Error ? err.message : String(err)); });
    return () => { live = false; };
  }, [Comp, attempt, importer]);
  const retry = useCallback(() => { setFailed(null); setAttempt((n) => n + 1); }, []);

  if (failed) {
    return (
      <div data-slot="canvas-failed" className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6">
        <EmptyState title="The canvas did not load" actions={<Button variant="outline" onClick={retry}><RotateCw />Retry</Button>}>
          <span role="alert">The drawing editor could not be fetched from the viewer's server. The panel still works; retry to load the drawing.</span>
        </EmptyState>
      </div>
    );
  }
  if (!sheets || !Comp) return <CanvasSkeleton />;
  return <Comp host={HOST} {...props} />;
}

/** test seam: forget the loaded module */
export function resetCanvasLoaderForTest(): void {
  loaded = null;
}
