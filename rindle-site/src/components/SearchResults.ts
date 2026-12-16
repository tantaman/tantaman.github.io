// Shared search hook for `/search`, `SearchPalette`, and `ExplorePanel`.
// - On SSR / initial hydration: paints preloaded SSR results synchronously via `useSsrSeed`.
// - In the browser: calls `POST /api/search` (1 tiny JSON request on the warm Worker isolate,
//   ZERO `.cow` page fetches in the browser) for unified BM25 + IVF semantic hybrid search.
// - Offline fallback: if `/api/search` is unreachable, falls back automatically to local
//   browser WASM `sqlite-mvcc` index-only search (`searchMeta`).

import { useEffect, useMemo, useState } from "react";

import { useSqlQuery, useSsrSeed } from "../db/react.tsx";
import { formatDate } from "../lib/format.ts";
import { pasteDate } from "../lib/paste.ts";
import {
  fetchSearchFacets,
  fetchServerSearch,
  getCachedSearchFacets,
  getCachedSearchResponse,
} from "../lib/search-api.ts";
import { formatThoughtTime, thoughtEpochMs } from "../lib/thoughts.ts";
import {
  EMPTY_FACET_CATALOG,
  filtersToSearchArgs,
  hasActiveSearchFilters,
  hybridSearchQuery,
  normalizeSearchFilters,
  searchFacetsQuery,
  type HybridSearchRow,
  type SearchFacetCatalog,
  type SearchFilters,
  type SearchMatchMode,
  type SearchTagOption,
} from "./Search.queries.ts";

export type SearchResult =
  | {
      kind: "post";
      id: string;
      title: string;
      preview: string;
      date: string;
      timestamp: number;
      color: string | null;
      score: number;
      matchMode: SearchMatchMode;
    }
  | {
      kind: "thought";
      id: string;
      title: string;
      preview: string;
      date: string;
      timestamp: number;
      color: string | null;
      score: number;
      matchMode: SearchMatchMode;
    }
  | {
      kind: "paste";
      id: string;
      title: string;
      preview: string;
      date: string;
      timestamp: number;
      color: null;
      score: number;
      language: string;
      matchMode: SearchMatchMode;
    };

function normalize(value: string): string {
  return value.toLocaleLowerCase().normalize("NFKD");
}

function queryTerms(value: string): string[] {
  return [...new Set(normalize(value).split(/\s+/u).filter(Boolean).slice(0, 8))];
}

function plainText(value: string): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`#>*_~|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function previewAround(value: string, terms: readonly string[], fallback: string, max = 230): string {
  const primary = plainText(value);
  const alternate = plainText(fallback);
  const primaryNormalized = normalize(primary);
  const text = terms.some((term) => primaryNormalized.includes(term)) || !alternate ? primary : alternate;
  if (text.length <= max) return text;
  const haystack = normalize(text);
  const indexes = terms.map((term) => haystack.indexOf(term)).filter((index) => index >= 0);
  const first = indexes.length > 0 ? Math.min(...indexes) : 0;
  const start = Math.max(0, first - Math.floor(max * 0.32));
  const end = Math.min(text.length, start + max);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

function formatSnippet(row: HybridSearchRow, terms: readonly string[]): string {
  const ftsClean = plainText(row.snippet);
  if (ftsClean.length >= 16) {
    return ftsClean.length > 240 ? `${ftsClean.slice(0, 239).trim()}…` : ftsClean;
  }
  return previewAround(row.body, terms, row.subtitle);
}

function toSearchResult(row: HybridSearchRow, terms: readonly string[]): SearchResult {
  if (row.kind === "post") {
    return {
      kind: "post",
      id: row.id,
      title: row.title,
      preview: formatSnippet(row, terms),
      date: row.date ? formatDate(row.date) : "",
      timestamp: row.timestamp,
      color: row.color,
      score: row.score,
      matchMode: row.matchMode,
    };
  }
  if (row.kind === "thought") {
    const plain = plainText(row.body);
    return {
      kind: "thought",
      id: row.id,
      title: plain.length > 72 ? `${plain.slice(0, 72).trim()}…` : plain || "Untitled thought",
      preview: formatSnippet(row, terms),
      date: formatThoughtTime(row.timestamp),
      timestamp: thoughtEpochMs(row.timestamp),
      color: row.color,
      score: row.score,
      matchMode: row.matchMode,
    };
  }
  const title =
    row.title.trim() ||
    plainText(row.body).split(/\n/u)[0]?.slice(0, 90) ||
    "Untitled paste";
  return {
    kind: "paste",
    id: row.id,
    title,
    preview: formatSnippet(row, terms),
    date: pasteDate(row.timestamp),
    timestamp: row.timestamp,
    color: null,
    score: row.score,
    language: row.language ?? "text",
    matchMode: row.matchMode,
  };
}

export function useSearchResults(
  query: string,
  limit: number,
  rawFilters?: SearchFilters | readonly string[],
) {
  const search = query.trim();
  const filterObj: SearchFilters | undefined = Array.isArray(rawFilters)
    ? { tags: rawFilters }
    : (rawFilters as SearchFilters | undefined);
  const normalized = normalizeSearchFilters(filterObj);
  const filtersKey = JSON.stringify(filtersToSearchArgs(normalized));
  const activeFilters = useMemo(() => normalized, [filtersKey]);
  const filterArgs = useMemo(() => filtersToSearchArgs(activeFilters), [activeFilters]);
  const hasIntent = Boolean(search) || hasActiveSearchFilters(activeFilters);
  const currentKey = `${limit}:${filtersKey}:${search}`;

  // 1. Synchronous SSR seed (used on SSR + first hydration paint, triggers 0 browser WASM reads).
  const seedArgs = useMemo(
    () => ({ search, ...filterArgs, limit }),
    [filterArgs, limit, search],
  );
  const ssrSeed = useSsrSeed(hybridSearchQuery, seedArgs);

  // 2. Primary browser path: single Worker `POST /api/search` request (~4 KiB JSON, 0 `.cow` pages).
  const [apiState, setApiState] = useState<{
    key: string;
    rows: HybridSearchRow[];
    semantic: boolean;
    status: "idle" | "loading" | "complete" | "fallback";
  }>(() => {
    if (typeof window === "undefined" || !hasIntent) {
      return { key: currentKey, rows: [], semantic: false, status: "idle" };
    }
    const cached = getCachedSearchResponse(search, limit, activeFilters);
    if (cached) {
      return { key: currentKey, rows: cached.rows, semantic: cached.semantic, status: "complete" };
    }
    return { key: currentKey, rows: [], semantic: false, status: "loading" };
  });

  useEffect(() => {
    if (typeof window === "undefined" || !hasIntent) {
      setApiState({ key: currentKey, rows: [], semantic: false, status: "idle" });
      return;
    }
    const cached = getCachedSearchResponse(search, limit, activeFilters);
    if (cached) {
      setApiState({ key: currentKey, rows: cached.rows, semantic: cached.semantic, status: "complete" });
      return;
    }
    const controller = new AbortController();
    setApiState((prev) => ({
      key: currentKey,
      rows: prev.rows,
      semantic: prev.semantic,
      status: "loading",
    }));
    void fetchServerSearch(search, limit, activeFilters, controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      if (res) {
        setApiState({ key: currentKey, rows: res.rows, semantic: res.semantic, status: "complete" });
      } else {
        setApiState({ key: currentKey, rows: [], semantic: false, status: "fallback" });
      }
    });
    return () => {
      controller.abort();
    };
  }, [activeFilters, currentKey, hasIntent, limit, search]);

  const isFallback = apiState.key === currentKey && apiState.status === "fallback";

  // 3. Offline fallback ONLY: local browser WASM query stays completely inert (`search: ""`) unless
  //    `/api/search` fails (e.g. browser is offline).
  const fallbackArgs = useMemo(
    () =>
      isFallback
        ? { search, ...filterArgs, limit }
        : { search: "", limit: 1 },
    [filterArgs, isFallback, limit, search],
  );
  const [fallbackRows, fallbackState] = useSqlQuery(hybridSearchQuery, fallbackArgs);

  let rows: HybridSearchRow[];
  let complete: boolean;
  let semanticActive = false;

  if (!hasIntent) {
    rows = [];
    complete = true;
  } else if (apiState.key === currentKey && apiState.status === "complete") {
    rows = apiState.rows;
    complete = true;
    semanticActive = apiState.semantic;
  } else if (isFallback) {
    rows = fallbackRows;
    complete = fallbackState.status === "complete";
  } else if (ssrSeed.hasSeed) {
    rows = ssrSeed.data;
    complete = true;
  } else {
    rows = [];
    complete = false;
  }

  const terms = useMemo(() => queryTerms(search), [search]);
  const results = useMemo(
    () => rows.slice(0, limit).map((row) => toSearchResult(row, terms)),
    [limit, rows, terms],
  );

  const semanticPending = Boolean(search) && !complete;

  return {
    terms,
    results,
    complete,
    semanticPending,
    semanticActive,
    hasMore: rows.length > limit,
  };
}

/**
 * Load the unified facet catalog (`tags`, `concerns`, `forms`, `authors`, `types`) for `/search`.
 * Paints synchronously from SSR seed on initial load, refreshes via `GET /api/search/tags` (~4 KiB
 * JSON, 0 `.cow` pages), and only falls back to browser WASM if both API and SSR seed are absent.
 */
export function useSearchFacets(): { catalog: SearchFacetCatalog; complete: boolean } {
  const seedArgs = useMemo(() => ({}), []);
  const ssrSeed = useSsrSeed(searchFacetsQuery, seedArgs);

  const [apiState, setApiState] = useState<{
    catalog: SearchFacetCatalog;
    status: "loading" | "complete" | "fallback";
  }>(() => {
    if (typeof window === "undefined") {
      return {
        catalog: ssrSeed.hasSeed ? ssrSeed.data : EMPTY_FACET_CATALOG,
        status: ssrSeed.hasSeed ? "complete" : "loading",
      };
    }
    const cached = getCachedSearchFacets();
    if (cached) return { catalog: cached, status: "complete" };
    return {
      catalog: ssrSeed.hasSeed ? ssrSeed.data : EMPTY_FACET_CATALOG,
      status: "loading",
    };
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const cached = getCachedSearchFacets();
    if (cached) {
      setApiState({ catalog: cached, status: "complete" });
      return;
    }
    const controller = new AbortController();
    void fetchSearchFacets(controller.signal).then((catalog) => {
      if (controller.signal.aborted) return;
      if (catalog) {
        setApiState({ catalog, status: "complete" });
      } else if (ssrSeed.hasSeed) {
        setApiState({ catalog: ssrSeed.data, status: "complete" });
      } else {
        setApiState({ catalog: EMPTY_FACET_CATALOG, status: "fallback" });
      }
    });
    return () => {
      controller.abort();
    };
  }, [ssrSeed.hasSeed]);

  const isFallback = apiState.status === "fallback";
  const fallbackArgs = useMemo(() => ({ enabled: isFallback }), [isFallback]);
  const [fallbackCatalog, fallbackState] = useSqlQuery(searchFacetsQuery, fallbackArgs);

  if (apiState.status === "complete") {
    return { catalog: apiState.catalog, complete: true };
  }
  if (isFallback) {
    return { catalog: fallbackCatalog, complete: fallbackState.status === "complete" };
  }
  if (ssrSeed.hasSeed) {
    return { catalog: ssrSeed.data, complete: true };
  }
  return { catalog: EMPTY_FACET_CATALOG, complete: false };
}

export function useSearchTags(): { tags: SearchTagOption[]; complete: boolean } {
  const { catalog, complete } = useSearchFacets();
  return { tags: catalog.tags, complete };
}
