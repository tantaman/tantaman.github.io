// Shared client-side search hook for `/search`, `SearchPalette`, and `ExplorePanel`.
// Runs instant local BM25 full-text search in `sqlite-mvcc` WASM first, then seamlessly blends
// semantic IVF vector results (fused via Reciprocal Rank Fusion) once `/api/search/embed` returns
// without ever blanking already-visible lexical matches.

import { useEffect, useMemo, useState } from "react";

import { useSqlQuery } from "../db/react.tsx";
import { formatDate } from "../lib/format.ts";
import { pasteDate } from "../lib/paste.ts";
import { fetchQueryEmbedding, getCachedQueryEmbedding } from "../lib/search-embed.ts";
import { formatThoughtTime, thoughtEpochMs } from "../lib/thoughts.ts";
import {
  hybridSearchQuery,
  type HybridSearchRow,
  type SearchMatchMode,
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

export function useSearchResults(query: string, limit: number) {
  const search = query.trim();

  // 1. Instant local BM25 full-text query (matches SSR preload args on first paint).
  const lexicalArgs = useMemo(() => ({ search, limit }), [search, limit]);
  const [lexicalRows, lexicalState] = useSqlQuery(hybridSearchQuery, lexicalArgs);

  // 2. Parallel non-blocking query embedding fetch for semantic IVF vector fusion.
  const [embedState, setEmbedState] = useState<{
    query: string;
    vectorB64: string | null;
    done: boolean;
  }>(() => {
    const cached = typeof window !== "undefined" && search.length >= 2 ? getCachedQueryEmbedding(search) : undefined;
    return {
      query: search,
      vectorB64: cached ?? null,
      done: cached !== undefined || search.length < 2,
    };
  });

  useEffect(() => {
    if (typeof window === "undefined" || search.length < 2) {
      setEmbedState({ query: search, vectorB64: null, done: true });
      return;
    }
    const cached = getCachedQueryEmbedding(search);
    if (cached !== undefined) {
      setEmbedState({ query: search, vectorB64: cached, done: true });
      return;
    }
    const controller = new AbortController();
    setEmbedState({ query: search, vectorB64: null, done: false });
    void fetchQueryEmbedding(search, controller.signal).then((vectorB64) => {
      if (controller.signal.aborted) return;
      setEmbedState({ query: search, vectorB64, done: true });
    });
    return () => {
      controller.abort();
    };
  }, [search]);

  const activeVectorB64 =
    embedState.query === search && embedState.done ? embedState.vectorB64 : null;

  // 3. Hybrid FTS + Vector SQL query once the embedding arrives; keeps lexical rows visible while loading.
  const hybridArgs = useMemo(
    () => (activeVectorB64 ? { search, limit, vectorB64: activeVectorB64 } : { search: "", limit: 1 }),
    [activeVectorB64, limit, search],
  );
  const [hybridRows, hybridState] = useSqlQuery(hybridSearchQuery, hybridArgs);

  const usingHybrid = Boolean(activeVectorB64) && hybridState.status === "complete";
  const rows = usingHybrid ? hybridRows : lexicalRows;

  const terms = useMemo(() => queryTerms(search), [search]);
  const results = useMemo(
    () => rows.slice(0, limit).map((row) => toSearchResult(row, terms)),
    [limit, rows, terms],
  );

  const semanticPending =
    search.length >= 2 &&
    ((embedState.query !== search || !embedState.done) ||
      (Boolean(activeVectorB64) && hybridState.status !== "complete"));

  return {
    terms,
    results,
    complete: lexicalState.status === "complete",
    semanticPending,
    semanticActive: usingHybrid,
    hasMore: rows.length > limit,
  };
}
