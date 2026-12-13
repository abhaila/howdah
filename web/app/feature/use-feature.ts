/**
 * The Feature page's read model, fetched (HOW-114). One door — `getJSON`, so a 404 never lands
 * in state as data — and a poll only while it is worth it: on Build every 5 s (runs move on
 * their own), never on Plan (the operator is the only one changing it, and every write reloads).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON, HttpError } from "@/lib/net";
import type { FeatureView } from "../../feature";

export const BUILD_POLL_MS = 5000;

export function useFeature(id: string, opts: { poll?: boolean } = {}): {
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
    const t = setInterval(() => void reload(), BUILD_POLL_MS);
    return () => clearInterval(t);
  }, [opts.poll, reload]);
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
