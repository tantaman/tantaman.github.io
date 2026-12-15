// Browser helper for fetching query embeddings from `/api/search/embed` with LRU caching,
// in-flight request deduplication, and automatic backoff when Workers AI is unconfigured locally.

const CACHE_MAX = 128;
const UNAVAILABLE_BACKOFF_MS = 60_000;

const vectorCache = new Map<string, string | null>();
const inflight = new Map<string, Promise<string | null>>();
let unavailableUntil = 0;

export function getCachedQueryEmbedding(query: string): string | null | undefined {
  const key = query.trim().toLowerCase();
  if (!key) return null;
  if (!vectorCache.has(key)) return undefined;
  const val = vectorCache.get(key) ?? null;
  vectorCache.delete(key);
  vectorCache.set(key, val);
  return val;
}

function putCache(key: string, value: string | null): void {
  if (vectorCache.has(key)) {
    vectorCache.delete(key);
  } else if (vectorCache.size >= CACHE_MAX) {
    const oldest = vectorCache.keys().next().value;
    if (oldest !== undefined) vectorCache.delete(oldest);
  }
  vectorCache.set(key, value);
}

export async function fetchQueryEmbedding(query: string, signal?: AbortSignal): Promise<string | null> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return null;
  if (Date.now() < unavailableUntil) return null;

  const key = trimmed.toLowerCase();
  const cached = getCachedQueryEmbedding(trimmed);
  if (cached !== undefined) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    try {
      const res = await fetch("/api/search/embed", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: trimmed }),
        signal,
      });
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        ok?: boolean;
        available?: boolean;
        vectorB64?: string | null;
      };
      if (payload.available === false) {
        unavailableUntil = Date.now() + UNAVAILABLE_BACKOFF_MS;
        return null;
      }
      const b64 = typeof payload.vectorB64 === "string" && payload.vectorB64.length > 0
        ? payload.vectorB64
        : null;
      putCache(key, b64);
      return b64;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}
