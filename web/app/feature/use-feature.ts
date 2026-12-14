/**
 * The Feature page's read model, fetched (HOW-114). One door — `getJSON`, so a 404 never lands
 * in state as data — and a poll only while it is worth it: on Build every 5 s (runs move on
 * their own), and on Plan only while the co-pilot is thinking (HOW-126: every COPILOT_POLL_MS,
 * until its question arrives); otherwise the operator is the only one changing Plan, and every
 * write reloads.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON, HttpError } from "@/lib/net";
import type { FeatureView } from "../../feature";

export const BUILD_POLL_MS = 5000;
/** HOW-126: how often Plan asks whether the co-pilot's question has arrived, while it thinks */
export const COPILOT_POLL_MS = 2000;

export function useFeature(id: string, opts: { poll?: boolean; pollMs?: number } = {}): {
  view: FeatureView | null;
  error: string | null;
  reload: () => Promise<FeatureView | null>;
} {
  const [view, setView] = useState<FeatureView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const reload = useCallback(async () => {
    try {
      const v = await getJSON<FeatureView>(`/api/features/${encodeURIComponent(id)}`);
      if (live.current) { setView(v); setError(null); }
      return v;
    } catch (err) {
      if (live.current) setError(err instanceof HttpError && err.status === 404 ? "There is no feature with this id." : "The viewer's server did not answer.");
      return null;
    }
  }, [id]);
  useEffect(() => { setView(null); void reload(); }, [reload]);
  useEffect(() => {
    if (!opts.poll) return;
    const t = setInterval(() => void reload(), opts.pollMs ?? BUILD_POLL_MS);
    return () => clearInterval(t);
  }, [opts.poll, opts.pollMs, reload]);
  return { view, error, reload };
}

/** a write to the feature: POST JSON, and the server's refusal in its own words */
export async function postFeature(id: string, path: string, body: unknown = {}): Promise<{ ok: true; body: unknown } | { ok: false; status: number; error: string; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(`/api/features/${encodeURIComponent(id)}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    return { ok: false, status: 0, error: "The viewer's server did not answer.", body: null };
  }
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  return res.ok ? { ok: true, body: json } : { ok: false, status: res.status, error: json.error ?? `The server answered ${res.status}.`, body: json };
}

/**
 * HOW-126 (CP-2): store the canvas's PNG of a SAVED scene under its hash, for the co-pilot. Best
 * effort: a failure is silent, because a turn with no picture works from the text.
 */
export async function uploadPreview(id: string, hash: string, png: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await png.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const dataURL = `data:image/png;base64,${btoa(bin)}`;
  const res = await fetch(`/api/features/${encodeURIComponent(id)}/previews/${encodeURIComponent(hash)}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataURL }),
  }).catch(() => null);
  return !!res?.ok;
}
