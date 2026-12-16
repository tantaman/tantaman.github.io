import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useNavigate } from "@tanstack/react-router";

import {
  FacetSearchBar,
  buildSearchParams,
  termsToFilters,
} from "./FacetSearchBar.tsx";
import {
  hasActiveSearchFilters,
  type NormalizedSearchFilters,
  type SearchAxis,
  type SearchFilterTerm,
} from "./Search.queries.ts";
import {
  useSearchFacets,
  useSearchResults,
  type SearchResult,
} from "./SearchResults.ts";
import { SearchQueryBoundary } from "./SearchQueryBoundary.tsx";
import "./SearchPalette.css";

const PALETTE_QUERY_LIMIT = 12;
const PALETTE_RESULT_LIMIT = 10;
const NO_RESULTS: readonly SearchResult[] = Object.freeze([]);

export default function SearchPalette(props: { onClose: () => void }) {
  return (
    <SearchQueryBoundary>
      <SearchPaletteContent {...props} />
    </SearchQueryBoundary>
  );
}

function SearchPaletteContent({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const fullSearchButton = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [terms, setTerms] = useState<SearchFilterTerm[]>([]);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [visibleResultCount, setVisibleResultCount] = useState(0);
  const [barUi, setBarUi] = useState<{ showSuggest: boolean; pendingAxis: SearchAxis | null }>({
    showSuggest: true,
    pendingAxis: null,
  });
  const visibleResultsRef = useRef<readonly SearchResult[]>(NO_RESULTS);

  const { catalog } = useSearchFacets();
  const activeFilters = useMemo(() => termsToFilters(terms), [terms]);
  const hasActiveSearch = Boolean(debouncedQuery.trim()) || hasActiveSearchFilters(activeFilters);

  const handleUiStateChange = useCallback(
    (next: { showSuggest: boolean; pendingAxis: SearchAxis | null }) => {
      setBarUi((prev) =>
        prev.showSuggest === next.showSuggest && prev.pendingAxis === next.pendingAxis ? prev : next,
      );
    },
    [],
  );

  useEffect(() => {
    input.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  useEffect(() => {
    setActiveIndex(0);
  }, [debouncedQuery, terms]);

  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(visibleResultCount - 1, 0)));
  }, [visibleResultCount]);

  useEffect(() => {
    if (!hasActiveSearch) setVisibleResultCount(0);
  }, [hasActiveSearch]);

  useEffect(() => {
    document.querySelector(`#site-search-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  function handleQueryChange(next: string, immediate = false) {
    setQuery(next);
    if (timer.current) clearTimeout(timer.current);
    const trimmed = next.trim();
    if (!trimmed || immediate) {
      setDebouncedQuery(trimmed);
      return;
    }
    timer.current = setTimeout(() => setDebouncedQuery(trimmed), 150);
  }

  function handleTermsChange(nextTerms: SearchFilterTerm[], restoredQuery?: string) {
    setTerms(nextTerms);
    if (restoredQuery !== undefined) {
      if (timer.current) clearTimeout(timer.current);
      setQuery(restoredQuery);
      setDebouncedQuery(restoredQuery.trim());
    }
  }

  function handleClearAll() {
    if (timer.current) clearTimeout(timer.current);
    setTerms([]);
    setQuery("");
    setDebouncedQuery("");
  }

  function openResult(result: SearchResult) {
    onClose();
    if (result.kind === "post") {
      void navigate({ to: "/$slug", params: { slug: result.id } });
    } else if (result.kind === "thought") {
      void navigate({ to: "/thoughts/$id", params: { id: result.id } });
    } else {
      void navigate({ to: "/paste/$id", params: { id: result.id } });
    }
  }

  function openFullSearch() {
    const params = buildSearchParams(query, terms);
    onClose();
    void navigate({ to: "/search", search: params });
  }

  function handleUnhandledKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const visibleResults = visibleResultsRef.current;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) =>
        visibleResults.length === 0 ? 0 : (current + 1) % visibleResults.length,
      );
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) =>
        visibleResults.length === 0
          ? 0
          : (current - 1 + visibleResults.length) % visibleResults.length,
      );
    } else if (event.key === "Home" && visibleResults.length > 0) {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End" && visibleResults.length > 0) {
      event.preventDefault();
      setActiveIndex(visibleResults.length - 1);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      const result = visibleResults[activeIndex];
      if (result) openResult(result);
      else if (query.trim() || terms.length > 0) openFullSearch();
    }
  }

  function trapFocus(event: KeyboardEvent) {
    if (event.key !== "Tab" || barUi.showSuggest) return;
    if (event.shiftKey && event.target === input.current) {
      event.preventDefault();
      fullSearchButton.current?.focus();
    } else if (!event.shiftKey && event.target === fullSearchButton.current) {
      event.preventDefault();
      input.current?.focus();
    }
  }

  const waitingForDebounce = query.trim() !== debouncedQuery;
  const showingFacetPicker = barUi.showSuggest || barUi.pendingAxis !== null;
  if (!hasActiveSearch || showingFacetPicker) visibleResultsRef.current = NO_RESULTS;

  return (
    <div
      className="search-palette-backdrop"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <section
        className="search-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Search the site"
        onKeyDown={trapFocus}
      >
        <div className="search-palette-header">
          <FacetSearchBar
            terms={terms}
            query={query}
            catalog={catalog}
            onTermsChange={handleTermsChange}
            onQueryChange={handleQueryChange}
            onClearAll={handleClearAll}
            autoFocus
            inputId="site-search-palette-input"
            inputRef={input}
            trailing={<kbd>esc</kbd>}
            suggestMode="inline"
            defaultOpen
            closeOnBlur={false}
            onUnhandledKeyDown={handleUnhandledKeyDown}
            onUiStateChange={handleUiStateChange}
            fallbackAriaControls={!showingFacetPicker ? "site-search-palette-results" : undefined}
            fallbackAriaActiveDescendant={
              !showingFacetPicker && hasActiveSearch && !waitingForDebounce && visibleResultCount > 0
                ? `site-search-option-${activeIndex}`
                : undefined
            }
          />
        </div>

        {barUi.showSuggest ? (
          <PaletteFooter
            hintSelect
            fullSearchButton={fullSearchButton}
            onOpenFullSearch={openFullSearch}
            showViewAll={false}
          />
        ) : barUi.pendingAxis ? (
          <>
            <div className="search-palette-results">
              <div className="search-palette-status" aria-live="polite">
                <p>
                  {barUi.pendingAxis === "title"
                    ? "Type words to match in the title, then press Enter."
                    : `No matching ${barUi.pendingAxis} values.`}
                </p>
              </div>
            </div>
            <PaletteFooter
              hintSelect
              fullSearchButton={fullSearchButton}
              onOpenFullSearch={openFullSearch}
              showViewAll={false}
            />
          </>
        ) : hasActiveSearch ? (
          <ActivePaletteResults
            query={debouncedQuery}
            filters={activeFilters}
            waitingForDebounce={waitingForDebounce}
            activeIndex={activeIndex}
            setActiveIndex={setActiveIndex}
            visibleResultsRef={visibleResultsRef}
            onVisibleResultCount={setVisibleResultCount}
            onOpenResult={openResult}
            onOpenFullSearch={openFullSearch}
            fullSearchButton={fullSearchButton}
          />
        ) : (
          <PaletteResultsPanel
            status={query.trim() ? "Searching…" : "Type to search posts, thoughts, and pastes."}
            busy={query.trim().length > 0}
            visibleResults={NO_RESULTS}
            activeIndex={activeIndex}
            setActiveIndex={setActiveIndex}
            onOpenResult={openResult}
            onOpenFullSearch={openFullSearch}
            fullSearchButton={fullSearchButton}
            showViewAll={false}
          />
        )}
      </section>
    </div>
  );
}

function ActivePaletteResults({
  query,
  filters,
  waitingForDebounce,
  activeIndex,
  setActiveIndex,
  visibleResultsRef,
  onVisibleResultCount,
  onOpenResult,
  onOpenFullSearch,
  fullSearchButton,
}: {
  query: string;
  filters: NormalizedSearchFilters;
  waitingForDebounce: boolean;
  activeIndex: number;
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  visibleResultsRef: { current: readonly SearchResult[] };
  onVisibleResultCount: (count: number) => void;
  onOpenResult: (result: SearchResult) => void;
  onOpenFullSearch: () => void;
  fullSearchButton: { current: HTMLButtonElement | null };
}) {
  const { results, complete, hasMore } = useSearchResults(query, PALETTE_QUERY_LIMIT, filters);
  const visibleResults = useMemo(() => results.slice(0, PALETTE_RESULT_LIMIT), [results]);
  const interactiveResults = waitingForDebounce ? NO_RESULTS : visibleResults;

  useLayoutEffect(() => {
    visibleResultsRef.current = interactiveResults;
    onVisibleResultCount(interactiveResults.length);
  }, [interactiveResults, onVisibleResultCount, visibleResultsRef]);

  const status = waitingForDebounce || (!complete && visibleResults.length === 0)
    ? "Searching…"
    : visibleResults.length === 0
      ? "No matching posts, thoughts, or pastes."
      : null;

  return (
    <PaletteResultsPanel
      status={status}
      busy={waitingForDebounce || !complete}
      visibleResults={status ? [] : visibleResults}
      activeIndex={activeIndex}
      setActiveIndex={setActiveIndex}
      onOpenResult={onOpenResult}
      onOpenFullSearch={onOpenFullSearch}
      fullSearchButton={fullSearchButton}
      showViewAll={hasMore || results.length > PALETTE_RESULT_LIMIT}
    />
  );
}

function PaletteFooter({
  hintSelect = false,
  fullSearchButton,
  onOpenFullSearch,
  showViewAll,
}: {
  hintSelect?: boolean;
  fullSearchButton: { current: HTMLButtonElement | null };
  onOpenFullSearch: () => void;
  showViewAll: boolean;
}) {
  return (
    <footer className="search-palette-footer">
      <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
      <span><kbd>↵</kbd> {hintSelect ? "select" : "open"}</span>
      <button ref={fullSearchButton} type="button" onClick={onOpenFullSearch}>
        {showViewAll ? "View all results" : "Full search"}
      </button>
    </footer>
  );
}

function PaletteResultsPanel({
  status,
  busy,
  visibleResults,
  activeIndex,
  setActiveIndex,
  onOpenResult,
  onOpenFullSearch,
  fullSearchButton,
  showViewAll,
}: {
  status: string | null;
  busy: boolean;
  visibleResults: readonly SearchResult[];
  activeIndex: number;
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  onOpenResult: (result: SearchResult) => void;
  onOpenFullSearch: () => void;
  fullSearchButton: { current: HTMLButtonElement | null };
  showViewAll: boolean;
}) {
  return (
    <>
      <div
        id="site-search-palette-results"
        className="search-palette-results"
        role="listbox"
        aria-busy={busy}
      >
        {status ? (
          <div className="search-palette-status" aria-live="polite">
            {status === "Searching…" ? <span className="search-palette-spinner" aria-hidden="true" /> : null}
            <p>{status}</p>
          </div>
        ) : visibleResults.map((result, index) => (
          <button
            key={`${result.kind}:${result.id}`}
            id={`site-search-option-${index}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === activeIndex}
            className="search-palette-result"
            data-active={index === activeIndex ? "" : undefined}
            onMouseMove={() => setActiveIndex(index)}
            onClick={() => onOpenResult(result)}
          >
            <span className={`site-search-kind kind-${result.kind}`}>{result.kind}</span>
            <span className="search-palette-result-copy">
              <strong>{result.title}</strong>
              <small>{result.preview}</small>
            </span>
            <span className="search-palette-result-meta">
              {result.matchMode === "semantic"
                ? "semantic"
                : result.kind === "paste"
                  ? result.language
                  : result.date}
            </span>
          </button>
        ))}
      </div>

      <PaletteFooter
        fullSearchButton={fullSearchButton}
        onOpenFullSearch={onOpenFullSearch}
        showViewAll={showViewAll}
      />
    </>
  );
}
