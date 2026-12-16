import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";

import {
  SEARCH_AXES,
  normalizeSearchFilters,
  normalizeSearchTags,
  normalizeSearchTypes,
  type NormalizedSearchFilters,
  type SearchAxis,
  type SearchFacetCatalog,
  type SearchFilterTerm,
} from "./Search.queries.ts";

export interface SearchRouteParams {
  q?: string;
  tags?: string;
  concern?: string;
  type?: string;
  form?: string;
  author?: string;
  title?: string;
}

export type SuggestionItem =
  | { kind: "axis"; axis: SearchAxis; label: string; hint: string }
  | { kind: "value"; axis: SearchAxis; value: string; label: string; hint: string }
  | { kind: "query"; value: string; label: string; hint: string };

const MAX_TERMS = 10;
const MAX_SUGGESTIONS = 10;

export const AXIS_HINT: Record<SearchAxis, string> = {
  title: "words in the title",
  tag: "a subject or #hashtag",
  concern: "a thematic concern",
  type: "post, thought, or paste",
  form: "essay, story, meditation…",
  author: "who wrote the post",
};

export const AXIS_PLACEHOLDER: Record<SearchAxis, string> = {
  title: "words in the title…",
  tag: "which tag…",
  concern: "which concern…",
  type: "which type…",
  form: "which form…",
  author: "whose posts…",
};

export function parseCsvList(raw: unknown): string[] {
  if (typeof raw === "string") return raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(raw)) {
    return raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function parseTitleList(raw: unknown): string[] {
  if (typeof raw === "string") return raw.split("|").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(raw)) {
    return raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function validateSearchRouteParams(raw: Record<string, unknown>): SearchRouteParams {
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
}

export function parseFiltersFromSearch(search: SearchRouteParams): NormalizedSearchFilters {
  return normalizeSearchFilters({
    tags: parseCsvList(search.tags),
    concerns: parseCsvList(search.concern),
    types: normalizeSearchTypes(parseCsvList(search.type)),
    forms: parseCsvList(search.form),
    authors: parseCsvList(search.author),
    titles: parseTitleList(search.title),
  });
}

export function filtersToTerms(filters: NormalizedSearchFilters): SearchFilterTerm[] {
  const out: SearchFilterTerm[] = [];
  for (const v of filters.titles) out.push({ axis: "title", value: v });
  for (const v of filters.tags) out.push({ axis: "tag", value: v });
  for (const v of filters.concerns) out.push({ axis: "concern", value: v });
  for (const v of filters.types) out.push({ axis: "type", value: v });
  for (const v of filters.forms) out.push({ axis: "form", value: v });
  for (const v of filters.authors) out.push({ axis: "author", value: v });
  return out;
}

export function termsToFilters(terms: readonly SearchFilterTerm[]): NormalizedSearchFilters {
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

export function buildSearchParams(q: string, terms: readonly SearchFilterTerm[]): SearchRouteParams {
  const trimmed = q.trim();
  const f = termsToFilters(terms);
  const out: SearchRouteParams = {};
  if (trimmed) out.q = trimmed;
  if (f.tags.length > 0) out.tags = f.tags.join(",");
  if (f.concerns.length > 0) out.concern = f.concerns.join(",");
  if (f.types.length > 0) out.type = f.types.join(",");
  if (f.forms.length > 0) out.form = f.forms.join(",");
  if (f.authors.length > 0) out.author = f.authors.join(",");
  if (f.titles.length > 0) out.title = f.titles.join("|");
  return out;
}

export function termsEqual(a: readonly SearchFilterTerm[], b: readonly SearchFilterTerm[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, idx) => item.axis === b[idx].axis && item.value === b[idx].value);
}

export function displayTermValue(term: SearchFilterTerm, catalog: SearchFacetCatalog): string {
  if (term.axis === "author") {
    return catalog.authors.find((a) => a.value === term.value)?.label ?? term.value;
  }
  return term.value;
}

function pluralCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function buildSuggestions(
  pendingAxis: SearchAxis | null,
  rawInput: string,
  catalog: SearchFacetCatalog,
  existingTerms: readonly SearchFilterTerm[],
): SuggestionItem[] {
  const trimmed = rawInput.trim();
  const needle = trimmed.replace(/^#+/u, "").toLowerCase();

  if (!pendingAxis) {
    // Prefix-only match so ordinary words (like "meaning") never flash unrelated axes (like "form").
    const matchingAxes = SEARCH_AXES.filter((axis) => !needle || axis.startsWith(needle));
    if (needle && matchingAxes.length === 0) {
      return [];
    }
    const items: SuggestionItem[] = matchingAxes.map((axis) => ({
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

export interface FacetSearchBarProps {
  terms: readonly SearchFilterTerm[];
  query: string;
  catalog: SearchFacetCatalog;
  onTermsChange: (nextTerms: SearchFilterTerm[], restoredQuery?: string) => void;
  onQueryChange: (nextQuery: string, immediate?: boolean) => void;
  onClearAll: () => void;
  autoFocus?: boolean;
  inputId?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  trailing?: ReactNode;
  /**
   * `"floating"` (used on `/search`): suggestion list floats flush beneath the box.
   * `"inline"` (used inside Cmd+K palette): suggestion list renders inside the modal flow so it
   * never clips under `overflow: hidden` and swaps cleanly with live search results.
   */
  suggestMode?: "floating" | "inline";
  /** Open the facet picker automatically on initial mount (used inside Cmd+K). */
  defaultOpen?: boolean;
  /** Keep the facet menu closed when blur occurs outside? Defaults to true in floating mode, false in inline mode. */
  closeOnBlur?: boolean;
  /** Optional keydown fallback when suggestions are NOT intercepting keys (used by Cmd+K result navigation). */
  onUnhandledKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  /** Optional notifier when suggestion list visibility or pending facet changes. */
  onUiStateChange?: (state: { showSuggest: boolean; pendingAxis: SearchAxis | null }) => void;
  /** Extra ARIA attributes when the parent owns the results listbox in inline mode. */
  fallbackAriaControls?: string;
  fallbackAriaActiveDescendant?: string;
}

export function FacetSearchBar({
  terms,
  query,
  catalog,
  onTermsChange,
  onQueryChange,
  onClearAll,
  autoFocus = false,
  inputId,
  inputRef: externalRef,
  trailing,
  suggestMode = "floating",
  defaultOpen = false,
  closeOnBlur,
  onUnhandledKeyDown,
  onUiStateChange,
  fallbackAriaControls,
  fallbackAriaActiveDescendant,
}: FacetSearchBarProps) {
  const internalRef = useRef<HTMLInputElement>(null);
  const inputRef = externalRef ?? internalRef;
  const listRef = useRef<HTMLUListElement>(null);
  const menuId = useId();

  const [pendingAxis, setPendingAxis] = useState<SearchAxis | null>(null);
  const [pendingValue, setPendingValue] = useState("");
  const [stashedQuery, setStashedQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [activeIndex, setActiveIndex] = useState(0);

  const displayedInput = pendingAxis ? pendingValue : query;
  const suggestions = useMemo(
    () => buildSuggestions(pendingAxis, displayedInput, catalog, terms),
    [catalog, displayedInput, pendingAxis, terms],
  );

  const showSuggest = open && suggestions.length > 0;
  const shouldCloseOnBlur = closeOnBlur ?? suggestMode === "floating";

  useEffect(() => {
    setActiveIndex(0);
  }, [pendingAxis, displayedInput]);

  useEffect(() => {
    if (!showSuggest) return;
    listRef.current?.querySelector(`[aria-selected="true"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, showSuggest]);

  useEffect(() => {
    onUiStateChange?.({ showSuggest, pendingAxis });
  }, [onUiStateChange, pendingAxis, showSuggest]);

  function activateAxis(axis: SearchAxis, initialVal = "") {
    if (!pendingAxis && query.trim()) {
      setStashedQuery(query);
    }
    setPendingAxis(axis);
    setPendingValue(initialVal);
    setOpen(true);
    setActiveIndex(0);
    inputRef.current?.focus();
  }

  function exitPendingAxis(reopenList = false) {
    const restored = stashedQuery;
    setPendingAxis(null);
    setPendingValue("");
    setStashedQuery(null);
    setActiveIndex(0);
    setOpen(reopenList);
    if (restored !== null) {
      onQueryChange(restored, true);
    }
  }

  function commitTerm(term: SearchFilterTerm) {
    const duplicate = terms.some(
      (t) => t.axis === term.axis && t.value.toLowerCase() === term.value.toLowerCase(),
    );
    const nextTerms = duplicate ? [...terms] : terms.length >= MAX_TERMS ? [...terms] : [...terms, term];
    const restored = stashedQuery ?? query;
    setPendingAxis(null);
    setPendingValue("");
    setStashedQuery(null);
    setActiveIndex(0);
    setOpen(false);
    onTermsChange(nextTerms, restored);
    inputRef.current?.focus();
  }

  function removeTerm(index: number) {
    const nextTerms = terms.filter((_, idx) => idx !== index);
    onTermsChange(nextTerms);
    if (suggestMode === "inline" && nextTerms.length === 0 && !query.trim() && !pendingAxis) {
      setOpen(true);
    }
    inputRef.current?.focus();
  }

  function handleClear() {
    setPendingAxis(null);
    setPendingValue("");
    setStashedQuery(null);
    setActiveIndex(0);
    setOpen(suggestMode === "inline");
    onClearAll();
    inputRef.current?.focus();
  }

  function handleSelectSuggestion(item: SuggestionItem) {
    if (item.kind === "axis") {
      setPendingAxis(item.axis);
      setPendingValue("");
      setOpen(true);
      setActiveIndex(0);
      inputRef.current?.focus();
      return;
    }
    if (item.kind === "value") {
      commitTerm({ axis: item.axis, value: item.value });
      return;
    }
    setOpen(false);
    onQueryChange(item.value, true);
  }

  function handleInputChange(next: string) {
    if (!pendingAxis) {
      if (next.startsWith("#")) {
        setPendingAxis("tag");
        setPendingValue(next.slice(1));
        setOpen(true);
        setActiveIndex(0);
        return;
      }
      const colon = next.indexOf(":");
      if (colon > 0) {
        const prefix = next.slice(0, colon).trim().toLowerCase() as SearchAxis;
        if (SEARCH_AXES.includes(prefix)) {
          setPendingAxis(prefix);
          setPendingValue(next.slice(colon + 1).trimStart());
          setOpen(true);
          setActiveIndex(0);
          return;
        }
      }
      setOpen(next.trim().length > 0 ? true : suggestMode === "inline" ? terms.length === 0 : true);
      onQueryChange(next, false);
      return;
    }

    setOpen(true);
    setPendingValue(next);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (showSuggest) {
        event.preventDefault();
        setActiveIndex((idx) =>
          (idx + (event.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length,
        );
        return;
      }
      if (suggestMode === "floating" && !open) {
        event.preventDefault();
        setOpen(true);
        return;
      }
      onUnhandledKeyDown?.(event);
      return;
    }

    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      if (showSuggest && suggestions[activeIndex]) {
        event.preventDefault();
        handleSelectSuggestion(suggestions[activeIndex]);
        return;
      }
      if (pendingAxis === "title" && pendingValue.trim()) {
        event.preventDefault();
        commitTerm({ axis: "title", value: pendingValue.trim().slice(0, 120) });
        return;
      }
      if (pendingAxis) {
        event.preventDefault();
        return;
      }
      if (onUnhandledKeyDown) {
        onUnhandledKeyDown(event);
        return;
      }
      event.preventDefault();
      setOpen(false);
      onQueryChange(query, true);
      return;
    }

    if (event.key === "Tab" && showSuggest && suggestions.length > 0) {
      event.preventDefault();
      handleSelectSuggestion(suggestions[activeIndex] ?? suggestions[0]);
      return;
    }

    if (event.key === "Escape") {
      if (pendingAxis) {
        event.preventDefault();
        exitPendingAxis(suggestMode === "inline" && terms.length === 0 && !stashedQuery?.trim());
        return;
      }
      if (suggestMode === "floating" && open) {
        event.preventDefault();
        setOpen(false);
        return;
      }
      onUnhandledKeyDown?.(event);
      return;
    }

    if (event.key === "Backspace" && !displayedInput) {
      if (pendingAxis) {
        event.preventDefault();
        exitPendingAxis(suggestMode === "inline" && terms.length === 0 && !stashedQuery?.trim());
        return;
      }
      if (terms.length > 0) {
        event.preventDefault();
        removeTerm(terms.length - 1);
        return;
      }
    }

    onUnhandledKeyDown?.(event);
  }

  const activeOption = showSuggest ? suggestions[activeIndex] : undefined;
  const hasAnything = terms.length > 0 || displayedInput.trim().length > 0 || pendingAxis !== null;

  const suggestList = showSuggest ? (
    <ul
      ref={listRef}
      id={menuId}
      className={`site-search-suggest${suggestMode === "inline" ? " is-inline" : ""}`}
      role="listbox"
      aria-label={pendingAxis ? `${pendingAxis} values` : "Search facets"}
    >
      {suggestions.map((item, index) => (
        <li
          key={
            item.kind === "axis"
              ? `axis:${item.axis}`
              : item.kind === "value"
                ? `${item.axis}:${item.value}`
                : `q:${item.value}`
          }
          id={`${menuId}-${index}`}
          role="option"
          aria-selected={index === activeIndex}
          onMouseMove={() => setActiveIndex(index)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => handleSelectSuggestion(item)}
        >
          <span className="site-search-suggest-label">
            {item.kind === "value" && pendingAxis !== "title" ? (
              <HighlightedLabel label={item.label} needle={displayedInput} />
            ) : (
              item.label
            )}
          </span>
          <span className="site-search-suggest-hint">{item.hint}</span>
        </li>
      ))}
    </ul>
  ) : null;

  return (
    <div className={`site-search-shell mode-${suggestMode}`}>
      <div className={`site-search-bar${showSuggest && suggestMode === "floating" ? " is-open" : ""}`}>
        <div
          className="site-search-box"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault();
              inputRef.current?.focus();
              if (suggestMode === "floating") setOpen(true);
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
            id={inputId}
            type="text"
            value={displayedInput}
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            data-pending-axis={pendingAxis ? "true" : undefined}
            onChange={(event) => handleInputChange(event.target.value)}
            onFocus={() => {
              if (suggestMode === "floating") setOpen(true);
            }}
            onBlur={() => {
              if (shouldCloseOnBlur) setOpen(false);
            }}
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
            aria-expanded={showSuggest || Boolean(fallbackAriaControls)}
            aria-controls={showSuggest ? menuId : fallbackAriaControls}
            aria-autocomplete="list"
            aria-activedescendant={
              activeOption ? `${menuId}-${activeIndex}` : fallbackAriaActiveDescendant
            }
            autoFocus={autoFocus}
          />

          {trailing}
        </div>

        {suggestMode === "floating" ? suggestList : null}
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
        {hasAnything ? (
          <button
            type="button"
            className="site-search-axis clear"
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleClear}
          >
            clear
          </button>
        ) : null}
      </div>

      {suggestMode === "inline" ? suggestList : null}
    </div>
  );
}
