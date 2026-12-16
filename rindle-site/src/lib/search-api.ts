// Browser client for the Worker `/api/search` and `/api/search/tags` endpoints (hybrid BM25 +
// IVF vector search and tag catalog on the warm Cloudflare Worker isolate — 0 `.cow` page fetches
// in the browser).

import {
  normalizeSearchTags,
  type HybridSearchRow,
  type SearchTagOption,
} from "../components/Search.queries.ts";

export interface SearchApiResult {
  rows: HybridSearchRow[];
  semantic: boolean;
}

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 30_000;
const TAGS_CACHE_TTL_MS = 60_000;

interface CacheEntry {
  result: SearchApiResult;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<SearchApiResult | null>>();

let tagsCache: { tags: SearchTagOption[]; expiresAt: number } | null = null;
let tagsInflight: Promise<SearchTagOption[] | null> | null = null;

function cacheKey(query: string, limit: number, tags: readonly string[] = []): string {
  const normalizedTags = [...normalizeSearchTags(tags)].sort().join(",");
  return `${limit}:${normalizedTags}:${query.trim().toLowerCase()}`;
}

export function clearSearchApiCache(): void {
  cache.clear();
  tagsCache = null;
}

export function getCachedSearchResponse(
  query: string,
  limit: number,
  tags: readonly string[] = [],
): SearchApiResult | undefined {
  const key = cacheKey(query, limit, tags);
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit.result;
}

/**
 * Execute hybrid FTS + vector (and/or tag-filtered) search on the Cloudflare Worker (`/api/search`).
 * Returns `null` on network/server failure so callers can fall back to local browser WASM search.
 */
export async function fetchServerSearch(
  query: string,
  limit: number,
  tags: readonly string[] = [],
  signal?: AbortSignal,
): Promise<SearchApiResult | null> {
  const trimmed = query.trim();
  const normalizedTags = normalizeSearchTags(tags);
  if (!trimmed && normalizedTags.length === 0) return { rows: [], semantic: false };

  const cached = getCachedSearchResponse(trimmed, limit, normalizedTags);
  if (cached) return cached;

  const key = cacheKey(trimmed, limit, normalizedTags);
  const existing = inflight.get(key);
  if (existing) return existing;

  const work = (async (): Promise<SearchApiResult | null> => {
    try {
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          query: trimmed,
          ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
          limit,
        }),
        signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        ok?: boolean;
        semantic?: boolean;
        rows?: HybridSearchRow[];
      };
      if (!data.ok || !Array.isArray(data.rows)) return null;
      const result: SearchApiResult = {
        rows: data.rows,
        semantic: Boolean(data.semantic),
      };
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { result, expiresAt: Date.now() + CACHE_TTL_MS });
      return result;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, work);
  return work;
}

export function getCachedSearchTags(): SearchTagOption[] | undefined {
  if (!tagsCache) return undefined;
  if (tagsCache.expiresAt <= Date.now()) {
    tagsCache = null;
    return undefined;
  }
  return tagsCache.tags;
}

/**
 * Fetch the unified tag catalog (post subjects/concerns + thought tags) from `/api/search/tags`.
 * Returns `null` on network/server failure so callers can fall back to SSR seed or local WASM.
 */
export async function fetchSearchTags(signal?: AbortSignal): Promise<SearchTagOption[] | null> {
  const cached = getCachedSearchTags();
  if (cached) return cached;
  if (tagsInflight) return tagsInflight;

  const work = (async (): Promise<SearchTagOption[] | null> => {
    try {
      const res = await fetch("/api/search/tags", {
        method: "GET",
        credentials: "same-origin",
        signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { ok?: boolean; tags?: SearchTagOption[] };
      if (!data.ok || !Array.isArray(data.tags)) return null;
      tagsCache = { tags: data.tags, expiresAt: Date.now() + TAGS_CACHE_TTL_MS };
      return data.tags;
    } catch {
      return null;
    } finally {
      tagsInflight = null;
    }
  })();

  tagsInflight = work;
  return work;
}
