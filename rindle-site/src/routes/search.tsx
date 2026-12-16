import { useEffect, useMemo, useRef, useState } from "react";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";

import {
  FacetSearchBar,
  buildSearchParams,
  filtersToTerms,
  parseFiltersFromSearch,
  termsEqual,
  termsToFilters,
  validateSearchRouteParams,
} from "../components/FacetSearchBar.tsx";
import {
  SEARCH_MAX_LIMIT,
  SEARCH_PAGE_SIZE,
  filtersToSearchArgs,
  hasActiveSearchFilters,
  hybridSearchQuery,
  normalizeSearchFilters,
  searchFacetsQuery,
  type NormalizedSearchFilters,
  type SearchFilterTerm,
} from "../components/Search.queries.ts";
import { SearchQueryBoundary } from "../components/SearchQueryBoundary.tsx";
import {
  useSearchFacets,
  useSearchResults,
  type SearchResult,
} from "../components/SearchResults.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/search")({
  validateSearch: validateSearchRouteParams,
  loaderDeps: ({ search }) => ({
    search: search.q ?? "",
    filters: parseFiltersFromSearch(search),
  }),
  loader: db.loader({
    // Seed direct requests for first paint; live typeahead is driven by useSearchResults/useSearchFacets.
    ssr: ({ deps }) => {
      const search = typeof deps.search === "string" ? deps.search.trim() : "";
      const filters = normalizeSearchFilters(deps.filters);
      const queries: Array<
        ReturnType<typeof searchFacetsQuery> | ReturnType<typeof hybridSearchQuery>
      > = [searchFacetsQuery({})];
      if (search || hasActiveSearchFilters(filters)) {
        queries.push(
          hybridSearchQuery({
            search,
            ...filtersToSearchArgs(filters),
            limit: SEARCH_PAGE_SIZE,
          }),
        );
      }
      return queries;
    },
  }),
  head: () => ({
    meta: [
      { title: "Search — Tantaman" },
      { name: "description", content: "Search posts, thoughts, and shared pastes by text, meaning, or facets." },
    ],
  }),
  component: SearchRoute,
});

function SearchRoute() {
  return (
    <SearchQueryBoundary>
      <SearchPage />
    </SearchQueryBoundary>
  );
}

function ResultLink({ result }: { result: SearchResult }) {
  const content = (
    <>
      <div className="site-search-result-head">
        <span className={`site-search-kind kind-${result.kind}`}>{result.kind}</span>
        <h2>{result.title}</h2>
      </div>
      <p>{result.preview}</p>
      <div className="site-search-result-meta">
        {result.date ? <time>{result.date}</time> : null}
        {result.kind === "paste" ? <span>{result.language}</span> : null}
        {result.matchMode === "semantic" ? <span className="site-search-mode">semantic</span> : null}
      </div>
    </>
  );

  if (result.kind === "post") return <Link to="/$slug" params={{ slug: result.id }}>{content}</Link>;
  if (result.kind === "thought") return <Link to="/thoughts/$id" params={{ id: result.id }}>{content}</Link>;
  return <Link to="/paste/$id" params={{ id: result.id }}>{content}</Link>;
}

function SearchPage() {
  const routeSearch = Route.useSearch();
  const navigate = useNavigate({ from: "/search" });
  const routeTerms = useMemo(
    () => filtersToTerms(parseFiltersFromSearch(routeSearch)),
    [
      routeSearch.tags,
      routeSearch.concern,
      routeSearch.type,
      routeSearch.form,
      routeSearch.author,
      routeSearch.title,
    ],
  );
  const initialHasIntent = Boolean(routeSearch.q?.trim()) || routeTerms.length > 0;

  const [terms, setTerms] = useState<SearchFilterTerm[]>(routeTerms);
  const [query, setQuery] = useState(routeSearch.q ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState(routeSearch.q ?? "");
  const [limit, setLimit] = useState(SEARCH_PAGE_SIZE);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const { catalog } = useSearchFacets();
  const activeFilters = useMemo(() => termsToFilters(terms), [terms]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  // Sync external URL changes (browser back/forward or links to `/search?...`).
  useEffect(() => {
    const nextQ = routeSearch.q ?? "";
    const sameQ = nextQ === debouncedQuery && nextQ === query.trim();
    const sameTerms = termsEqual(routeTerms, terms);
    if (sameQ && sameTerms) return;
    if (timer.current) clearTimeout(timer.current);
    setTerms(routeTerms);
    setQuery(nextQ);
    setDebouncedQuery(nextQ);
    setLimit(SEARCH_PAGE_SIZE);
  }, [
    routeSearch.q,
    routeSearch.tags,
    routeSearch.concern,
    routeSearch.type,
    routeSearch.form,
    routeSearch.author,
    routeSearch.title,
  ]);

  function syncUrl(nextQuery: string, nextTerms: readonly SearchFilterTerm[]) {
    void navigate({ search: buildSearchParams(nextQuery, nextTerms), replace: true });
  }

  function handleQueryChange(next: string, immediate = false) {
    setQuery(next);
    setLimit(SEARCH_PAGE_SIZE);
    if (timer.current) clearTimeout(timer.current);
    if (immediate) {
      const trimmed = next.trim();
      setDebouncedQuery(trimmed);
      syncUrl(trimmed, terms);
      return;
    }
    timer.current = setTimeout(() => {
      const trimmed = next.trim();
      setDebouncedQuery(trimmed);
      syncUrl(trimmed, terms);
    }, 220);
  }

  function handleTermsChange(nextTerms: SearchFilterTerm[], restoredQuery?: string) {
    setTerms(nextTerms);
    setLimit(SEARCH_PAGE_SIZE);
    if (restoredQuery !== undefined) {
      if (timer.current) clearTimeout(timer.current);
      const trimmed = restoredQuery.trim();
      setQuery(restoredQuery);
      setDebouncedQuery(trimmed);
      syncUrl(trimmed, nextTerms);
    } else {
      syncUrl(debouncedQuery, nextTerms);
    }
  }

  function handleClearAll() {
    if (timer.current) clearTimeout(timer.current);
    setTerms([]);
    setQuery("");
    setDebouncedQuery("");
    setLimit(SEARCH_PAGE_SIZE);
    syncUrl("", []);
  }

  const hasActiveSearch = Boolean(debouncedQuery.trim()) || hasActiveSearchFilters(activeFilters);

  return (
    <section className="site-search-page">
      <header>
        <p className="site-search-kicker">hybrid index</p>
        <h1>Find anything.</h1>
        <p>Posts, thoughts, and shared pastes—full-text BM25, semantic vectors, and structured facets in SQLite.</p>
      </header>

      <FacetSearchBar
        terms={terms}
        query={query}
        catalog={catalog}
        onTermsChange={handleTermsChange}
        onQueryChange={handleQueryChange}
        onClearAll={handleClearAll}
        autoFocus={!initialHasIntent}
        suggestMode="floating"
      />

      {hasActiveSearch ? (
        <ActiveSearchPageResults
          query={debouncedQuery}
          filters={activeFilters}
          terms={terms}
          limit={limit}
          onLoadMore={() => setLimit((value) => Math.min(value + SEARCH_PAGE_SIZE, SEARCH_MAX_LIMIT))}
        />
      ) : (
        <div className="site-search-status" aria-live="polite">
          Start typing to search, or pick a facet above.
        </div>
      )}
    </section>
  );
}

function ActiveSearchPageResults({
  query,
  filters,
  terms,
  limit,
  onLoadMore,
}: {
  query: string;
  filters: NormalizedSearchFilters;
  terms: readonly SearchFilterTerm[];
  limit: number;
  onLoadMore: () => void;
}) {
  const { results, complete, semanticActive, hasMore } = useSearchResults(query, limit, filters);
  const facetSummary =
    terms.length > 0 ? ` · ${terms.map((t) => `${t.axis}:${t.value}`).join(" ")}` : "";

  return (
    <>
      <div className="site-search-status" aria-live="polite">
        {!complete
          ? "Searching…"
          : `${results.length}${hasMore ? "+" : ""} match${results.length === 1 ? "" : "es"}${facetSummary}${semanticActive ? " · hybrid" : ""}`}
      </div>

      {results.length === 0 && complete ? (
        <div className="site-search-empty">
          <span aria-hidden="true">∅</span>
          <p>No matching posts, thoughts, or pastes.</p>
        </div>
      ) : (
        <div className="site-search-results">
          {results.map((result) => (
            <article key={`${result.kind}:${result.id}`} className="site-search-result">
              <ResultLink result={result} />
            </article>
          ))}
        </div>
      )}

      {hasMore && limit < SEARCH_MAX_LIMIT ? (
        <button
          type="button"
          className="site-search-more"
          onClick={onLoadMore}
          disabled={!complete}
        >{complete ? "Search deeper" : "Loading…"}</button>
      ) : null}
    </>
  );
}
