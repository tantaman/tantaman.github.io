// Browser client for the Worker `/api/search` and `/api/search/tags` endpoints (hybrid BM25 +
// IVF vector search and facet catalog on the warm Cloudflare Worker isolate — 0 `.cow` page fetches
// in the browser).

import {
  filtersToSearchArgs,
  hasActiveSearchFilters,
  normalizeSearchFilters,
  type HybridSearchRow,
  type SearchFacetCatalog,
  type SearchFilters,
  type SearchTagOption,
} from "../components/Search.queries.ts";

export interface SearchApiResult {
  rows: HybridSearchRow[];
  semantic: boolean;
}

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 30_000;
const FACETS_CACHE_TTL_MS = 60_000;

interface CacheEntry {
  result: SearchApiResult;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<SearchApiResult | null>>();

let facetsCache: { catalog: SearchFacetCatalog; expiresAt: number } | null = null;
let facetsInflight: Promise<SearchFacetCatalog | null> | null = null;

function serializeFiltersKey(rawFilters?: SearchFilters): string {
  const f = normalizeSearchFilters(rawFilters);
  return [
    [...f.tags].sort().join(","),
    [...f.concerns].sort().join(","),
    [...f.types].sort().join(","),
    [...f.forms].sort().join(","),
    [...f.authors].sort().join(","),
    [...f.titles].map((t) => t.toLowerCase()).sort().join("|"),
  ].join(";");
}

function cacheKey(query: string, limit: number, filters?: SearchFilters): string {
  return `${limit}:${serializeFiltersKey(filters)}:${query.trim().toLowerCase()}`;
}

export function clearSearchApiCache(): void {
  cache.clear();
  facetsCache = null;
}

export function getCachedSearchResponse(
  query: string,
  limit: number,
  filters?: SearchFilters,
): SearchApiResult | undefined {
  const key = cacheKey(query, limit, filters);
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
 * Execute hybrid FTS + vector (and/or facet-filtered) search on the Cloudflare Worker (`/api/search`).
 * Returns `null` on network/server failure so callers can fall back to local browser WASM search.
 */
export async function fetchServerSearch(
  query: string,
  limit: number,
  rawFilters?: SearchFilters,
  signal?: AbortSignal,
): Promise<SearchApiResult | null> {
  const trimmed = query.trim();
  const filters = normalizeSearchFilters(rawFilters);
  if (!trimmed && !hasActiveSearchFilters(filters)) return { rows: [], semantic: false };

  const cached = getCachedSearchResponse(trimmed, limit, filters);
  if (cached) return cached;

  const key = cacheKey(trimmed, limit, filters);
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
          ...filtersToSearchArgs(filters),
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

export function getCachedSearchFacets(): SearchFacetCatalog | undefined {
  if (!facetsCache) return undefined;
  if (facetsCache.expiresAt <= Date.now()) {
    facetsCache = null;
    return undefined;
  }
  return facetsCache.catalog;
}

/**
 * Fetch the unified search facet catalog (`tags`, `concerns`, `forms`, `authors`, `types`)
 * from `/api/search/tags`. Returns `null` on failure so callers can fall back to SSR seed or WASM.
 */
export async function fetchSearchFacets(signal?: AbortSignal): Promise<SearchFacetCatalog | null> {
  const cached = getCachedSearchFacets();
  if (cached) return cached;
  if (facetsInflight) return facetsInflight;

  const work = (async (): Promise<SearchFacetCatalog | null> => {
    try {
      const res = await fetch("/api/search/tags", {
        method: "GET",
        credentials: "same-origin",
        signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        ok?: boolean;
        catalog?: SearchFacetCatalog;
        tags?: SearchTagOption[];
      };
      if (!data.ok) return null;
      const catalog: SearchFacetCatalog | null = data.catalog
        ? data.catalog
        : Array.isArray(data.tags)
          ? { tags: data.tags, concerns: [], forms: [], authors: [], types: [] }
          : null;
      if (!catalog) return null;
      facetsCache = { catalog, expiresAt: Date.now() + FACETS_CACHE_TTL_MS };
      return catalog;
    } catch {
      return null;
    } finally {
      facetsInflight = null;
    }
  })();

  facetsInflight = work;
  return work;
}

export function getCachedSearchTags(): SearchTagOption[] | undefined {
  return getCachedSearchFacets()?.tags;
}

export async function fetchSearchTags(signal?: AbortSignal): Promise<SearchTagOption[] | null> {
  const catalog = await fetchSearchFacets(signal);
  return catalog ? catalog.tags : null;
}
