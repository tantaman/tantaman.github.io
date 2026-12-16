import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";

import {
  SEARCH_AXES,
  SEARCH_MAX_LIMIT,
  SEARCH_PAGE_SIZE,
  filtersToSearchArgs,
  hasActiveSearchFilters,
  hybridSearchQuery,
  normalizeSearchFilters,
  normalizeSearchTags,
  normalizeSearchTypes,
  searchFacetsQuery,
  type NormalizedSearchFilters,
  type SearchAxis,
  type SearchFacetCatalog,
  type SearchFilterTerm,
} from "../components/Search.queries.ts";
import { SearchQueryBoundary } from "../components/SearchQueryBoundary.tsx";
import {
  useSearchFacets,
  useSearchResults,
  type SearchResult,
} from "../components/SearchResults.ts";
import { db } from "../db/tanstack.ts";

interface SearchParams {
  q?: string;
  tags?: string;
  concern?: string;
  type?: string;
  form?: string;
  author?: string;
  title?: string;
}

type SuggestionItem =
  | { kind: "axis"; axis: SearchAxis; label: string; hint: string }
  | { kind: "value"; axis: SearchAxis; value: string; label: string; hint: string }
  | { kind: "query"; value: string; label: string; hint: string };

const MAX_TERMS = 10;
const MAX_SUGGESTIONS = 10;

const AXIS_HINT: Record<SearchAxis, string> = {
  title: "words in the title",
  tag: "a subject or #hashtag",
  concern: "a thematic concern",
  type: "post, thought, or paste",
  form: "essay, story, meditation…",
  author: "who wrote the post",
};

const AXIS_PLACEHOLDER: Record<SearchAxis, string> = {
  title: "words in the title…",
  tag: "which tag…",
  concern: "which concern…",
  type: "which type…",
  form: "which form…",
  author: "whose posts…",
};

function parseCsvList(raw: unknown): string[] {
  if (typeof raw === "string") return raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(raw)) {
    return raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function parseTitleList(raw: unknown): string[] {
  if (typeof raw === "string") {
    return raw.split("|").map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function parseFiltersFromSearch(search: SearchParams): NormalizedSearchFilters {
  return normalizeSearchFilters({
    tags: parseCsvList(search.tags),
    concerns: parseCsvList(search.concern),
    types: normalizeSearchTypes(parseCsvList(search.type)),
    forms: parseCsvList(search.form),
    authors: parseCsvList(search.author),
    titles: parseTitleList(search.title),
  });
}

function filtersToTerms(filters: NormalizedSearchFilters): SearchFilterTerm[] {
  const out: SearchFilterTerm[] = [];
  for (const v of filters.titles) out.push({ axis: "title", value: v });
  for (const v of filters.tags) out.push({ axis: "tag", value: v });
  for (const v of filters.concerns) out.push({ axis: "concern", value: v });
  for (const v of filters.types) out.push({ axis: "type", value: v });
  for (const v of filters.forms) out.push({ axis: "form", value: v });
  for (const v of filters.authors) out.push({ axis: "author", value: v });
  return out;
}

function termsToFilters(terms: readonly SearchFilterTerm[]): NormalizedSearchFilters {
  const tags: string[] = [];
  const concerns: string[] = [];
  const types: string[] = [];
  const forms: string[] = [];
  const authors: string[] = [];
  const titles: string[] = [];
  for (const term of terms) {
    if (term.axis === "tag") tags.push(term.value);
    else if (term.axis === "concern") concerns.push(term.value);
    else if (term.axis === "type") types.push(term.value);
    else if (term.axis === "form") forms.push(term.value);
    else if (term.axis === "author") authors.push(term.value);
    else if (term.axis === "title") titles.push(term.value);
  }
  return normalizeSearchFilters({
    tags,
    concerns,
    types: normalizeSearchTypes(types),
    forms,
    authors,
    titles,
  });
}

function buildSearchParams(q: string, terms: readonly SearchFilterTerm[]): SearchParams {
  const trimmed = q.trim();
  const f = termsToFilters(terms);
  const out: SearchParams = {};
  if (trimmed) out.q = trimmed;
  if (f.tags.length > 0) out.tags = f.tags.join(",");
  if (f.concerns.length > 0) out.concern = f.concerns.join(",");
  if (f.types.length > 0) out.type = f.types.join(",");
  if (f.forms.length > 0) out.form = f.forms.join(",");
  if (f.authors.length > 0) out.author = f.authors.join(",");
  if (f.titles.length > 0) out.title = f.titles.join("|");
  return out;
}

function termsEqual(a: readonly SearchFilterTerm[], b: readonly SearchFilterTerm[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, idx) => item.axis === b[idx].axis && item.value === b[idx].value);
}

function displayTermValue(term: SearchFilterTerm, catalog: SearchFacetCatalog): string {
  if (term.axis === "author") {
    return catalog.authors.find((a) => a.value === term.value)?.label ?? term.value;
  }
  return term.value;
}

function pluralCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function buildSuggestions(
  pendingAxis: SearchAxis | null,
  rawInput: string,
  catalog: SearchFacetCatalog,
  existingTerms: readonly SearchFilterTerm[],
): SuggestionItem[] {
  const trimmed = rawInput.trim();
  const needle = trimmed.replace(/^#+/u, "").toLowerCase();

  if (!pendingAxis) {
    const matchingAxes = SEARCH_AXES.filter((axis) => !needle || axis.includes(needle));
    const orderedAxes = [
      ...matchingAxes.filter((axis) => axis.startsWith(needle)),
      ...matchingAxes.filter((axis) => !axis.startsWith(needle)),
    ];
    if (needle && orderedAxes.length === 0) {
      // Free-text phrase that doesn't match any facet name: let live results show unobstructed.
      return [];
    }
    const items: SuggestionItem[] = orderedAxes.map((axis) => ({
      kind: "axis",
      axis,
      label: `${axis}:`,
      hint: AXIS_HINT[axis],
    }));
    if (trimmed) {
      items.push({
        kind: "query",
        value: trimmed,
        label: `search “${trimmed}”`,
        hint: "full-text + semantic",
      });
    }
    return items.slice(0, MAX_SUGGESTIONS);
  }

  const used = new Set(
    existingTerms
      .filter((t) => t.axis === pendingAxis)
      .map((t) => t.value.toLowerCase()),
  );

  const rankMatch = <T,>(
    list: readonly T[],
    getKeys: (item: T) => string[],
  ): T[] => {
    if (!needle) return [...list];
    const prefix: T[] = [];
    const contains: T[] = [];
    for (const item of list) {
      const keys = getKeys(item).map((k) => k.toLowerCase());
      if (keys.some((k) => k.startsWith(needle))) prefix.push(item);
      else if (keys.some((k) => k.includes(needle))) contains.push(item);
    }
    return [...prefix, ...contains];
  };

  switch (pendingAxis) {
    case "tag": {
      const available = catalog.tags.filter((t) => !used.has(t.tag));
      const pool = needle
        ? rankMatch(available, (t) => [t.tag, t.label])
        : [
            ...available.filter((t) => t.tag.length > 1),
            ...available.filter((t) => t.tag.length <= 1),
          ];
      return pool.slice(0, MAX_SUGGESTIONS).map((opt) => ({
        kind: "value",
        axis: "tag",
        value: opt.tag,
        label: opt.label,
        hint:
          opt.postCount > 0 && opt.thoughtCount > 0
            ? pluralCount(opt.count, "item", "items")
            : opt.postCount > 0
              ? pluralCount(opt.postCount, "post", "posts")
              : pluralCount(opt.thoughtCount, "thought", "thoughts"),
      }));
    }
    case "concern": {
      const available = catalog.concerns.filter((c) => !used.has(c.value));
      return rankMatch(available, (c) => [c.value, c.label])
        .slice(0, MAX_SUGGESTIONS)
        .map((opt) => ({
          kind: "value",
          axis: "concern",
          value: opt.value,
          label: opt.label,
          hint: pluralCount(opt.count, "post", "posts"),
        }));
    }
    case "type": {
      const available = catalog.types.filter((t) => !used.has(t.value));
      return rankMatch(available, (t) => [t.value, t.label])
        .slice(0, MAX_SUGGESTIONS)
        .map((opt) => ({
          kind: "value",
          axis: "type",
          value: opt.value,
          label: opt.label,
          hint: pluralCount(opt.count, "item", "items"),
        }));
    }
    case "form": {
      const available = catalog.forms.filter((f) => !used.has(f.value));
      return rankMatch(available, (f) => [f.value, f.label])
        .slice(0, MAX_SUGGESTIONS)
        .map((opt) => ({
          kind: "value",
          axis: "form",
          value: opt.value,
          label: opt.label,
          hint: pluralCount(opt.count, "post", "posts"),
        }));
    }
    case "author": {
      const available = catalog.authors.filter((a) => !used.has(a.value));
      return rankMatch(available, (a) => [a.value, a.label])
        .slice(0, MAX_SUGGESTIONS)
        .map((opt) => ({
          kind: "value",
          axis: "author",
          value: opt.value,
          label: opt.label,
          hint: pluralCount(opt.count, "post", "posts"),
        }));
    }
    case "title": {
      if (!trimmed) return [];
      return [
        {
          kind: "value",
          axis: "title",
          value: trimmed.slice(0, 120),
          label: `contains “${trimmed.slice(0, 120)}”`,
          hint: "title",
        },
      ];
    }
  }
}

function HighlightedLabel({ label, needle }: { label: string; needle: string }) {
  const clean = needle.trim().replace(/^#+/u, "").toLowerCase();
  if (!clean) return <>{label}</>;
  const idx = label.toLowerCase().indexOf(clean);
  if (idx < 0) return <>{label}</>;
  return (
    <>
      {label.slice(0, idx)}
      <mark>{label.slice(idx, idx + clean.length)}</mark>
      {label.slice(idx + clean.length)}
    </>
  );
}

export const Route = createFileRoute("/search")({
  validateSearch: (raw: Record<string, unknown>): SearchParams => {
    const q = typeof raw.q === "string" && raw.q.length <= 200 ? raw.q : undefined;
    const tags = normalizeSearchTags(parseCsvList(raw.tags));
    const concern = normalizeSearchTags(parseCsvList(raw.concern));
    const type = normalizeSearchTypes(parseCsvList(raw.type));
    const form = parseCsvList(raw.form).map((s) => s.toLowerCase()).slice(0, 8);
    const author = parseCsvList(raw.author).map((s) => s.toLowerCase()).slice(0, 8);
    const title = parseTitleList(raw.title).slice(0, 8);
    return {
      ...(q ? { q } : {}),
      ...(tags.length > 0 ? { tags: tags.join(",") } : {}),
      ...(concern.length > 0 ? { concern: concern.join(",") } : {}),
      ...(type.length > 0 ? { type: type.join(",") } : {}),
      ...(form.length > 0 ? { form: form.join(",") } : {}),
      ...(author.length > 0 ? { author: author.join(",") } : {}),
      ...(title.length > 0 ? { title: title.join("|") } : {}),
    };
  },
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
  const [pendingAxis, setPendingAxis] = useState<SearchAxis | null>(null);
  const [inputValue, setInputValue] = useState(routeSearch.q ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState(routeSearch.q ?? "");
  const [stashedQuery, setStashedQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [limit, setLimit] = useState(SEARCH_PAGE_SIZE);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const menuId = useId();

  const { catalog } = useSearchFacets();

  const suggestions = useMemo(
    () => buildSuggestions(pendingAxis, inputValue, catalog, terms),
    [catalog, inputValue, pendingAxis, terms],
  );

  const activeFilters = useMemo(() => termsToFilters(terms), [terms]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  // Sync external URL changes (browser back/forward or links to `/search?...`).
  useEffect(() => {
    const nextQ = routeSearch.q ?? "";
    const sameQ = nextQ === debouncedQuery && (pendingAxis !== null || nextQ === inputValue.trim());
    const sameTerms = termsEqual(routeTerms, terms);
    if (sameQ && sameTerms) return;
    if (timer.current) clearTimeout(timer.current);
    setTerms(routeTerms);
    setPendingAxis(null);
    setStashedQuery(null);
    setInputValue(nextQ);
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

  useEffect(() => {
    setActiveIndex(0);
  }, [pendingAxis, inputValue]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[aria-selected="true"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  function syncUrl(nextQuery: string, nextTerms: readonly SearchFilterTerm[]) {
    void navigate({ search: buildSearchParams(nextQuery, nextTerms), replace: true });
  }

  function scheduleQueryUpdate(value: string, currentTerms: readonly SearchFilterTerm[]) {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const trimmed = value.trim();
      setDebouncedQuery(trimmed);
      syncUrl(trimmed, currentTerms);
    }, 220);
  }

  function activateAxis(axis: SearchAxis, initialVal = "") {
    if (!pendingAxis && inputValue.trim()) {
      setStashedQuery(inputValue);
    }
    setPendingAxis(axis);
    setInputValue(initialVal);
    setOpen(true);
    setActiveIndex(0);
    inputRef.current?.focus();
  }

  function exitPendingAxis() {
    const restored = stashedQuery ?? "";
    setPendingAxis(null);
    setStashedQuery(null);
    setInputValue(restored);
    setActiveIndex(0);
  }

  function commitTerm(term: SearchFilterTerm) {
    const duplicate = terms.some(
      (t) => t.axis === term.axis && t.value.toLowerCase() === term.value.toLowerCase(),
    );
    const nextTerms = duplicate ? terms : terms.length >= MAX_TERMS ? terms : [...terms, term];
    const restored = stashedQuery ?? "";
    setTerms(nextTerms);
    setPendingAxis(null);
    setStashedQuery(null);
    setInputValue(restored);
    setDebouncedQuery(restored.trim());
    setLimit(SEARCH_PAGE_SIZE);
    setActiveIndex(0);
    setOpen(false);
    syncUrl(restored, nextTerms);
    inputRef.current?.focus();
  }

  function removeTerm(index: number) {
    const nextTerms = terms.filter((_, idx) => idx !== index);
    setTerms(nextTerms);
    setLimit(SEARCH_PAGE_SIZE);
    syncUrl(debouncedQuery, nextTerms);
    inputRef.current?.focus();
  }

  function clearAll() {
    if (timer.current) clearTimeout(timer.current);
    setTerms([]);
    setPendingAxis(null);
    setStashedQuery(null);
    setInputValue("");
    setDebouncedQuery("");
    setLimit(SEARCH_PAGE_SIZE);
    setOpen(false);
    syncUrl("", []);
    inputRef.current?.focus();
  }

  function handleSelectSuggestion(item: SuggestionItem) {
    if (item.kind === "axis") {
      setPendingAxis(item.axis);
      setInputValue("");
      setOpen(true);
      setActiveIndex(0);
      inputRef.current?.focus();
      return;
    }
    if (item.kind === "value") {
      commitTerm({ axis: item.axis, value: item.value });
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    setInputValue(item.value);
    setDebouncedQuery(item.value.trim());
    setLimit(SEARCH_PAGE_SIZE);
    setOpen(false);
    syncUrl(item.value, terms);
  }

  function handleInputChange(next: string) {
    setOpen(true);

    if (!pendingAxis) {
      // Typing `#...` at the start of the bar snaps straight into `tag:` facet completion.
      if (next.startsWith("#")) {
        setPendingAxis("tag");
        setInputValue(next.slice(1));
        setActiveIndex(0);
        return;
      }
      // Typing `tag:`, `concern:`, `type:`, `form:`, `author:`, `title:` enters that facet immediately.
      const colon = next.indexOf(":");
      if (colon > 0) {
        const prefix = next.slice(0, colon).trim().toLowerCase() as SearchAxis;
        if (SEARCH_AXES.includes(prefix)) {
          setPendingAxis(prefix);
          setInputValue(next.slice(colon + 1).trimStart());
          setActiveIndex(0);
          return;
        }
      }
      setInputValue(next);
      setLimit(SEARCH_PAGE_SIZE);
      scheduleQueryUpdate(next, terms);
      return;
    }

    setInputValue(next);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (suggestions.length > 0) {
        setActiveIndex((idx) =>
          (idx + (event.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length,
        );
      }
      return;
    }

    if (event.key === "Enter" || (event.key === "Tab" && open && suggestions.length > 0)) {
      if (open && suggestions[activeIndex]) {
        event.preventDefault();
        handleSelectSuggestion(suggestions[activeIndex]);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (pendingAxis === "title" && inputValue.trim()) {
          commitTerm({ axis: "title", value: inputValue.trim().slice(0, 120) });
          return;
        }
        if (!pendingAxis) {
          if (timer.current) clearTimeout(timer.current);
          const trimmed = inputValue.trim();
          setDebouncedQuery(trimmed);
          setOpen(false);
          syncUrl(trimmed, terms);
        }
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      if (open) {
        setOpen(false);
      } else if (pendingAxis) {
        exitPendingAxis();
      }
      return;
    }

    if (event.key === "Backspace" && !inputValue) {
      if (pendingAxis) {
        event.preventDefault();
        exitPendingAxis();
      } else if (terms.length > 0) {
        event.preventDefault();
        removeTerm(terms.length - 1);
      }
    }
  }

  const hasActiveSearch = Boolean(debouncedQuery.trim()) || hasActiveSearchFilters(activeFilters);
  const showSuggest = open && suggestions.length > 0;
  const activeOption = showSuggest ? suggestions[activeIndex] : undefined;

  return (
    <section className="site-search-page">
      <header>
        <p className="site-search-kicker">hybrid index</p>
        <h1>Find anything.</h1>
        <p>Posts, thoughts, and shared pastes—full-text BM25, semantic vectors, and structured facets in SQLite.</p>
      </header>

      <div className={`site-search-bar${showSuggest ? " is-open" : ""}`}>
        <div
          className="site-search-box"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault();
              inputRef.current?.focus();
              setOpen(true);
            }
          }}
        >
          {terms.map((term, index) => (
            <span key={`${term.axis}:${term.value}`} className="site-search-token">
              <span className="site-search-token-axis">{term.axis}</span>
              <span className="site-search-token-val">{displayTermValue(term, catalog)}</span>
              <button
                type="button"
                aria-label={`Remove ${term.axis} ${term.value}`}
                onClick={() => removeTerm(index)}
              >
                ×
              </button>
            </span>
          ))}

          {pendingAxis ? (
            <span className="site-search-token pending">
              <span className="site-search-token-axis">{pendingAxis}</span>
            </span>
          ) : null}

          <input
            ref={inputRef}
            type="text"
            value={inputValue}
            onChange={(event) => handleInputChange(event.target.value)}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={handleKeyDown}
            placeholder={
              pendingAxis
                ? AXIS_PLACEHOLDER[pendingAxis]
                : terms.length > 0
                  ? "Add another facet, or search text…"
                  : "Search posts & thoughts, or pick a facet…"
            }
            aria-label="Search posts, thoughts, and pastes"
            role="combobox"
            aria-expanded={showSuggest}
            aria-controls={showSuggest ? menuId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={activeOption ? `${menuId}-${activeIndex}` : undefined}
            autoFocus={!initialHasIntent}
          />
        </div>

        {showSuggest ? (
          <ul
            ref={listRef}
            id={menuId}
            className="site-search-suggest"
            role="listbox"
            aria-label={pendingAxis ? `${pendingAxis} values` : "Search facets"}
          >
            {suggestions.map((item, index) => (
              <li
                key={item.kind === "axis" ? `axis:${item.axis}` : item.kind === "value" ? `${item.axis}:${item.value}` : `q:${item.value}`}
                id={`${menuId}-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                onMouseMove={() => setActiveIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleSelectSuggestion(item)}
              >
                <span className="site-search-suggest-label">
                  {item.kind === "value" && pendingAxis !== "title" ? (
                    <HighlightedLabel label={item.label} needle={inputValue} />
                  ) : (
                    item.label
                  )}
                </span>
                <span className="site-search-suggest-hint">{item.hint}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="site-search-axes" aria-label="Search by facet">
        {SEARCH_AXES.map((axis) => (
          <button
            key={axis}
            type="button"
            className={`site-search-axis${axis === pendingAxis ? " current" : ""}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => activateAxis(axis)}
          >
            {axis}:
          </button>
        ))}
        {terms.length > 0 || inputValue.trim() || pendingAxis ? (
          <button type="button" className="site-search-axis clear" onClick={clearAll}>
            clear
          </button>
        ) : null}
      </div>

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
