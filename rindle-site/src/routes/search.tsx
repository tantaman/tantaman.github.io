import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";

import {
  SEARCH_MAX_LIMIT,
  SEARCH_PAGE_SIZE,
  hybridSearchQuery,
  normalizeSearchTags,
  searchTagsQuery,
  type SearchTagOption,
} from "../components/Search.queries.ts";
import { SearchQueryBoundary } from "../components/SearchQueryBoundary.tsx";
import {
  useSearchResults,
  useSearchTags,
  type SearchResult,
} from "../components/SearchResults.ts";
import { db } from "../db/tanstack.ts";

interface SearchParams {
  q?: string;
  tags?: string;
}

const MAX_TAG_SUGGESTIONS = 12;
const POPULAR_TAG_COUNT = 10;
const INLINE_TAG_RE = /(?:^|\s)#([a-zA-Z0-9_-]*)$/u;

function parseTagsParam(raw: unknown): string[] {
  if (typeof raw === "string") return normalizeSearchTags(raw.split(","));
  if (Array.isArray(raw)) {
    return normalizeSearchTags(raw.filter((item): item is string => typeof item === "string"));
  }
  return [];
}

function buildSearchParams(q: string, tags: readonly string[]): SearchParams {
  const trimmed = q.trim();
  const normalized = normalizeSearchTags(tags);
  const out: SearchParams = {};
  if (trimmed) out.q = trimmed;
  if (normalized.length > 0) out.tags = normalized.join(",");
  return out;
}

function filterTagOptions(
  allTags: readonly SearchTagOption[],
  rawNeedle: string,
  selected: ReadonlySet<string>,
): SearchTagOption[] {
  const needle = rawNeedle.trim().replace(/^#+/u, "").toLowerCase();
  const available = allTags.filter((opt) => !selected.has(opt.tag));
  if (!needle) {
    const descriptive = available.filter((opt) => opt.tag.length > 1);
    const shorthand = available.filter((opt) => opt.tag.length <= 1);
    return [...descriptive, ...shorthand].slice(0, MAX_TAG_SUGGESTIONS);
  }

  const prefix: SearchTagOption[] = [];
  const contains: SearchTagOption[] = [];
  for (const opt of available) {
    if (opt.tag.startsWith(needle)) {
      prefix.push(opt);
    } else if (opt.tag.includes(needle)) {
      contains.push(opt);
    }
  }
  return [...prefix, ...contains].slice(0, MAX_TAG_SUGGESTIONS);
}

function facetLabel(facet: "tag" | "concern" | "thought"): string {
  if (facet === "tag") return "subject";
  return facet;
}

function HighlightedTagLabel({ label, needle }: { label: string; needle: string }) {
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
    const tags = parseTagsParam(raw.tags);
    return {
      ...(q ? { q } : {}),
      ...(tags.length > 0 ? { tags: tags.join(",") } : {}),
    };
  },
  loaderDeps: ({ search }) => ({
    search: search.q ?? "",
    tags: parseTagsParam(search.tags),
  }),
  loader: db.loader({
    // Seed direct requests for first paint; live typeahead is driven by useSearchResults/useSearchTags.
    ssr: ({ deps }) => {
      const search = typeof deps.search === "string" ? deps.search.trim() : "";
      const tags = Array.isArray(deps.tags) ? normalizeSearchTags(deps.tags) : [];
      const queries: Array<ReturnType<typeof searchTagsQuery> | ReturnType<typeof hybridSearchQuery>> = [
        searchTagsQuery({}),
      ];
      if (search || tags.length > 0) {
        queries.push(
          hybridSearchQuery({
            search,
            ...(tags.length > 0 ? { tags } : {}),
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
      { name: "description", content: "Search posts, thoughts, and shared pastes by text, meaning, or tags." },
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

function TagSuggestionsMenu({
  id,
  options,
  needle,
  activeIndex,
  onHover,
  onSelect,
  emptyText,
}: {
  id: string;
  options: readonly SearchTagOption[];
  needle: string;
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (tag: string) => void;
  emptyText: string;
}) {
  return (
    <ul id={id} className="site-search-tag-menu" role="listbox">
      {options.length === 0 ? (
        <li className="site-search-tag-menu-empty" role="option" aria-selected={false}>
          {emptyText}
        </li>
      ) : (
        options.map((opt, index) => (
          <li
            key={opt.tag}
            id={`${id}-opt-${opt.tag}`}
            role="option"
            aria-selected={index === activeIndex}
            className={`site-search-tag-option${index === activeIndex ? " is-active" : ""}`}
            onMouseEnter={() => onHover(index)}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(opt.tag);
            }}
          >
            <span className="site-search-tag-name">
              <span className="site-search-tag-hash" aria-hidden="true">#</span>
              <HighlightedTagLabel label={opt.label} needle={needle} />
            </span>
            <span className="site-search-tag-meta">
              <span className="site-search-tag-facets">
                {opt.facets.map((facet) => (
                  <span key={facet} className={`site-search-tag-facet facet-${facet}`}>
                    {facetLabel(facet)}
                  </span>
                ))}
              </span>
              <span className="site-search-tag-count">{opt.count}</span>
            </span>
          </li>
        ))
      )}
    </ul>
  );
}

function SearchPage() {
  const routeSearch = Route.useSearch();
  const navigate = useNavigate({ from: "/search" });
  const initialTags = useMemo(() => parseTagsParam(routeSearch.tags), [routeSearch.tags]);

  const [query, setQuery] = useState(routeSearch.q ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState(routeSearch.q ?? "");
  const [selectedTags, setSelectedTags] = useState<string[]>(initialTags);
  const [limit, setLimit] = useState(SEARCH_PAGE_SIZE);

  // Dedicated tag filter typeahead state
  const [tagInput, setTagInput] = useState("");
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [tagActiveIndex, setTagActiveIndex] = useState(0);

  // Inline `#tag` typeahead inside the main search input
  const [inlineDismissedToken, setInlineDismissedToken] = useState<string | null>(null);
  const [inlineActiveIndex, setInlineActiveIndex] = useState(0);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tagInputRef = useRef<HTMLInputElement>(null);
  const tagMenuId = useId();
  const inlineMenuId = useId();

  const { tags: allTags } = useSearchTags();
  const selectedTagSet = useMemo(() => new Set(selectedTags), [selectedTags]);

  const tagSuggestions = useMemo(
    () => filterTagOptions(allTags, tagInput, selectedTagSet),
    [allTags, selectedTagSet, tagInput],
  );

  const inlineMatch = useMemo(() => {
    const m = INLINE_TAG_RE.exec(query);
    if (!m) return null;
    return { full: m[0], needle: m[1] ?? "" };
  }, [query]);

  const inlineOpen =
    Boolean(inlineMatch) &&
    inlineDismissedToken !== inlineMatch?.full &&
    allTags.length > 0;

  const inlineSuggestions = useMemo(
    () => (inlineMatch ? filterTagOptions(allTags, inlineMatch.needle, selectedTagSet) : []),
    [allTags, inlineMatch, selectedTagSet],
  );

  const popularTags = useMemo(
    () => allTags.filter((opt) => opt.tag.length > 1).slice(0, POPULAR_TAG_COUNT),
    [allTags],
  );

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  useEffect(() => {
    const nextQ = routeSearch.q ?? "";
    const nextTags = parseTagsParam(routeSearch.tags);
    const sameQ = nextQ === query;
    const sameTags =
      nextTags.length === selectedTags.length &&
      nextTags.every((t, i) => t === selectedTags[i]);
    if (sameQ && sameTags) return;
    if (timer.current) clearTimeout(timer.current);
    setQuery(nextQ);
    setDebouncedQuery(nextQ);
    setSelectedTags(nextTags);
    setLimit(SEARCH_PAGE_SIZE);
  }, [routeSearch.q, routeSearch.tags]);

  useEffect(() => {
    setTagActiveIndex(0);
  }, [tagInput, tagSuggestions.length]);

  useEffect(() => {
    setInlineActiveIndex(0);
    if (!inlineMatch) setInlineDismissedToken(null);
  }, [inlineMatch?.full, inlineSuggestions.length]);

  function syncUrl(nextQuery: string, nextTags: readonly string[]) {
    void navigate({ search: buildSearchParams(nextQuery, nextTags), replace: true });
  }

  function updateQuery(value: string) {
    setQuery(value);
    setLimit(SEARCH_PAGE_SIZE);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const next = value.trim();
      setDebouncedQuery(next);
      syncUrl(next, selectedTags);
    }, 220);
  }

  function commitTags(nextTags: string[], nextQueryOverride?: string) {
    const normalized = normalizeSearchTags(nextTags);
    setSelectedTags(normalized);
    setLimit(SEARCH_PAGE_SIZE);
    if (nextQueryOverride !== undefined) {
      if (timer.current) clearTimeout(timer.current);
      const trimmed = nextQueryOverride.trim();
      setQuery(nextQueryOverride);
      setDebouncedQuery(trimmed);
      syncUrl(trimmed, normalized);
    } else {
      syncUrl(debouncedQuery, normalized);
    }
  }

  function addTagFromBar(tag: string) {
    if (!tag || selectedTagSet.has(tag)) return;
    commitTags([...selectedTags, tag]);
    setTagInput("");
    setTagActiveIndex(0);
    setTagMenuOpen(false);
  }

  function pickPopularTag(tag: string) {
    if (!tag || selectedTagSet.has(tag)) return;
    commitTags([...selectedTags, tag]);
  }

  function addTagFromInline(tag: string) {
    if (!tag) return;
    const stripped = query.replace(INLINE_TAG_RE, "").trimEnd();
    const nextQuery = stripped ? `${stripped} ` : "";
    const nextTags = selectedTagSet.has(tag) ? selectedTags : [...selectedTags, tag];
    setInlineDismissedToken(null);
    commitTags(nextTags, nextQuery);
    searchInputRef.current?.focus();
  }

  function removeTag(tag: string) {
    commitTags(selectedTags.filter((item) => item !== tag));
  }

  function clearAllTags() {
    commitTags([]);
    setTagInput("");
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!inlineOpen) return;
    if (event.key === "ArrowDown") {
      if (inlineSuggestions.length === 0) return;
      event.preventDefault();
      setInlineActiveIndex((idx) => (idx + 1) % inlineSuggestions.length);
    } else if (event.key === "ArrowUp") {
      if (inlineSuggestions.length === 0) return;
      event.preventDefault();
      setInlineActiveIndex((idx) => (idx - 1 + inlineSuggestions.length) % inlineSuggestions.length);
    } else if ((event.key === "Enter" || event.key === "Tab") && inlineSuggestions.length > 0) {
      event.preventDefault();
      const pick = inlineSuggestions[inlineActiveIndex] ?? inlineSuggestions[0];
      if (pick) addTagFromInline(pick.tag);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (inlineMatch) setInlineDismissedToken(inlineMatch.full);
    }
  }

  function handleTagInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setTagMenuOpen(true);
      if (tagSuggestions.length > 0) {
        setTagActiveIndex((idx) => (idx + 1) % tagSuggestions.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setTagMenuOpen(true);
      if (tagSuggestions.length > 0) {
        setTagActiveIndex((idx) => (idx - 1 + tagSuggestions.length) % tagSuggestions.length);
      }
    } else if (event.key === "Enter" || (event.key === "Tab" && tagInput.trim().length > 0)) {
      if (tagMenuOpen && tagSuggestions.length > 0) {
        event.preventDefault();
        const pick = tagSuggestions[tagActiveIndex] ?? tagSuggestions[0];
        if (pick) addTagFromBar(pick.tag);
      }
    } else if (event.key === "Escape") {
      setTagMenuOpen(false);
    } else if (event.key === "Backspace" && !tagInput && selectedTags.length > 0) {
      event.preventDefault();
      removeTag(selectedTags[selectedTags.length - 1]);
    }
  }

  const hasActiveSearch = Boolean(debouncedQuery.trim()) || selectedTags.length > 0;
  const activeInlineOption = inlineOpen ? inlineSuggestions[inlineActiveIndex] : undefined;
  const activeTagOption = tagMenuOpen ? tagSuggestions[tagActiveIndex] : undefined;

  return (
    <section className="site-search-page">
      <header>
        <p className="site-search-kicker">hybrid index</p>
        <h1>Find anything.</h1>
        <p>Posts, thoughts, and shared pastes—full-text BM25, semantic vector search, and tag filtering in SQLite.</p>
      </header>

      <div className="site-search-box-wrap">
        <div className="site-search-box">
          <span aria-hidden="true">⌕</span>
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => updateQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Search ideas, phrases, #tags, code…"
            aria-label="Search posts, thoughts, and pastes"
            aria-expanded={inlineOpen}
            aria-controls={inlineOpen ? inlineMenuId : undefined}
            aria-activedescendant={
              activeInlineOption ? `${inlineMenuId}-opt-${activeInlineOption.tag}` : undefined
            }
            autoFocus
          />
          {query ? <button type="button" onClick={() => updateQuery("")} aria-label="Clear search">×</button> : null}
        </div>

        {inlineOpen ? (
          <TagSuggestionsMenu
            id={inlineMenuId}
            options={inlineSuggestions}
            needle={inlineMatch?.needle ?? ""}
            activeIndex={inlineActiveIndex}
            onHover={setInlineActiveIndex}
            onSelect={addTagFromInline}
            emptyText={`No tags matching “#${inlineMatch?.needle ?? ""}”`}
          />
        ) : null}
      </div>

      <div className="site-search-tags-wrap">
        <div className="site-search-tags">
          <span className="site-search-tags-icon" aria-hidden="true">#</span>
          <div className="site-search-tags-flow">
            {selectedTags.map((tag) => (
              <span key={tag} className="site-search-tag-chip">
                <span className="site-search-tag-chip-hash" aria-hidden="true">#</span>
                {tag}
                <button
                  type="button"
                  onClick={() => removeTag(tag)}
                  aria-label={`Remove tag ${tag}`}
                >
                  ×
                </button>
              </span>
            ))}
            <input
              ref={tagInputRef}
              type="text"
              className="site-search-tag-input"
              value={tagInput}
              onChange={(event) => {
                setTagInput(event.target.value);
                setTagMenuOpen(true);
              }}
              onFocus={() => setTagMenuOpen(true)}
              onBlur={() => setTagMenuOpen(false)}
              onKeyDown={handleTagInputKeyDown}
              placeholder={selectedTags.length > 0 ? "Add another tag…" : "Filter by tag…"}
              aria-label="Filter results by tag"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={tagMenuOpen}
              aria-controls={tagMenuOpen ? tagMenuId : undefined}
              aria-activedescendant={
                activeTagOption ? `${tagMenuId}-opt-${activeTagOption.tag}` : undefined
              }
            />
          </div>
          {selectedTags.length > 1 ? (
            <button
              type="button"
              className="site-search-tags-clear"
              onClick={clearAllTags}
            >
              clear
            </button>
          ) : null}
        </div>

        {tagMenuOpen ? (
          <TagSuggestionsMenu
            id={tagMenuId}
            options={tagSuggestions}
            needle={tagInput}
            activeIndex={tagActiveIndex}
            onHover={setTagActiveIndex}
            onSelect={addTagFromBar}
            emptyText={
              tagInput.trim()
                ? `No tags matching “${tagInput.trim().replace(/^#+/u, "")}”`
                : "All tags selected"
            }
          />
        ) : null}
      </div>

      {hasActiveSearch ? (
        <ActiveSearchPageResults
          query={debouncedQuery}
          tags={selectedTags}
          limit={limit}
          onLoadMore={() => setLimit((value) => Math.min(value + SEARCH_PAGE_SIZE, SEARCH_MAX_LIMIT))}
        />
      ) : (
        <>
          <div className="site-search-status" aria-live="polite">
            Start typing to search, or pick a #tag.
          </div>
          {popularTags.length > 0 ? (
            <div className="site-search-popular" aria-label="Popular tags">
              {popularTags.map((opt) => (
                <button
                  key={opt.tag}
                  type="button"
                  className="site-search-popular-pill"
                  onClick={() => pickPopularTag(opt.tag)}
                >
                  <span>#{opt.label}</span>
                  <span className="site-search-popular-count">{opt.count}</span>
                </button>
              ))}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function ActiveSearchPageResults({
  query,
  tags,
  limit,
  onLoadMore,
}: {
  query: string;
  tags: readonly string[];
  limit: number;
  onLoadMore: () => void;
}) {
  const { results, complete, semanticActive, hasMore } = useSearchResults(query, limit, tags);
  const tagSuffix = tags.length > 0 ? ` · ${tags.map((t) => `#${t}`).join(" ")}` : "";

  return (
    <>
      <div className="site-search-status" aria-live="polite">
        {!complete
          ? "Searching…"
          : `${results.length}${hasMore ? "+" : ""} match${results.length === 1 ? "" : "es"}${tagSuffix}${semanticActive ? " · hybrid" : ""}`}
      </div>

      {results.length === 0 && complete ? (
        <div className="site-search-empty">
          <span aria-hidden="true">∅</span>
          <p>
            {tags.length > 0 && query.trim()
              ? `No matches for “${query.trim()}” tagged ${tags.map((t) => `#${t}`).join(" + ")}.`
              : tags.length > 0
                ? `No posts or thoughts tagged ${tags.map((t) => `#${t}`).join(" + ")}.`
                : "No matching posts, thoughts, or pastes."}
          </p>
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
