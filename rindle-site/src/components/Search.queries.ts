// Native hybrid Full-Text (BM25 + Block-Max WAND) and Vector (IVF-f16 cosine) search queries
// backed by `sqlite-mvcc`'s index-only `docId` scans on `searchDocument` (`search_doc_fts` +
// `search_doc_vec`) hydrated from the compact `searchMeta` table (~160 KiB total) across `main`
// (public) and attached `priv` (admin-only).

import { z } from "zod";

import {
  MAX_SEMANTIC_ONLY_DISTANCE,
  base64ToVector,
  buildFtsQuery,
  type SearchItemKind,
} from "../../shared/search-docs.ts";
import {
  inPlaceholders,
  likeEscapePattern,
  queryMapByIds,
  schemasFor,
  type DbSchema,
} from "../db/sql-helpers.ts";
import { defineSqlQuery, type SqlRunner } from "../db/types.ts";

export const SEARCH_PAGE_SIZE = 24;
export const SEARCH_MAX_LIMIT = 96;
const RRF_K = 60;

export type SearchMatchMode = "hybrid" | "lexical" | "semantic" | "tag";

export const SEARCH_AXES = ["title", "tag", "concern", "type", "form", "author"] as const;
export type SearchAxis = (typeof SEARCH_AXES)[number];

export interface SearchFilterTerm {
  axis: SearchAxis;
  value: string;
}

export interface SearchFilters {
  tags?: readonly string[];
  concerns?: readonly string[];
  types?: readonly SearchItemKind[];
  forms?: readonly string[];
  authors?: readonly string[];
  titles?: readonly string[];
}

export interface NormalizedSearchFilters {
  tags: string[];
  concerns: string[];
  types: SearchItemKind[];
  forms: string[];
  authors: string[];
  titles: string[];
}

export interface SearchTagOption {
  tag: string;
  label: string;
  count: number;
  postCount: number;
  thoughtCount: number;
  facets: Array<"tag" | "concern" | "thought">;
}

export interface SearchFacetValueOption {
  value: string;
  label: string;
  count: number;
}

export interface SearchFacetCatalog {
  tags: SearchTagOption[];
  concerns: SearchFacetValueOption[];
  forms: SearchFacetValueOption[];
  authors: SearchFacetValueOption[];
  types: SearchFacetValueOption[];
}

export const EMPTY_FACET_CATALOG: SearchFacetCatalog = {
  tags: [],
  concerns: [],
  forms: [],
  authors: [],
  types: [],
};

export function normalizeSearchTags(raw?: readonly string[]): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = item.trim().replace(/^#+/u, "").toLowerCase();
    if (!clean || clean.length > 64 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeFacetStrings(raw: readonly string[] | undefined, maxCount: number, maxLen: number): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = item.trim().toLowerCase();
    if (!clean || clean.length > maxLen || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxCount) break;
  }
  return out;
}

function normalizeTitleTerms(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = item.trim().replace(/\s+/gu, " ");
    const key = clean.toLowerCase();
    if (!clean || clean.length > 120 || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

const VALID_ITEM_KINDS = new Set<SearchItemKind>(["post", "thought", "paste"]);

export function normalizeSearchTypes(raw?: readonly string[]): SearchItemKind[] {
  if (!raw || raw.length === 0) return [];
  const out: SearchItemKind[] = [];
  const seen = new Set<SearchItemKind>();
  for (const item of raw) {
    const clean = item.trim().toLowerCase() as SearchItemKind;
    if (!VALID_ITEM_KINDS.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeSearchFilters(raw?: SearchFilters): NormalizedSearchFilters {
  return {
    tags: normalizeSearchTags(raw?.tags),
    concerns: normalizeSearchTags(raw?.concerns),
    types: normalizeSearchTypes(raw?.types),
    forms: normalizeFacetStrings(raw?.forms, 8, 32),
    authors: normalizeFacetStrings(raw?.authors, 8, 64),
    titles: normalizeTitleTerms(raw?.titles),
  };
}

export function hasActiveSearchFilters(filters: NormalizedSearchFilters): boolean {
  return (
    filters.tags.length > 0 ||
    filters.concerns.length > 0 ||
    filters.types.length > 0 ||
    filters.forms.length > 0 ||
    filters.authors.length > 0 ||
    filters.titles.length > 0
  );
}

export function filtersToSearchArgs(filters: NormalizedSearchFilters): Partial<NormalizedSearchFilters> {
  const out: Partial<NormalizedSearchFilters> = {};
  if (filters.tags.length > 0) out.tags = filters.tags;
  if (filters.concerns.length > 0) out.concerns = filters.concerns;
  if (filters.types.length > 0) out.types = filters.types;
  if (filters.forms.length > 0) out.forms = filters.forms;
  if (filters.authors.length > 0) out.authors = filters.authors;
  if (filters.titles.length > 0) out.titles = filters.titles;
  return out;
}

export interface HybridSearchRow {
  kind: SearchItemKind;
  id: string;
  title: string;
  subtitle: string;
  body: string;
  snippet: string;
  date: string | null;
  timestamp: number;
  color: string | null;
  language: string | null;
  score: number;
  bm25: number | null;
  vecDist: number | null;
  matchMode: SearchMatchMode;
}

export interface SearchPostRow {
  id: string;
  title: string;
  date: string;
  publishedAt: number;
  description: string | null;
  body: string;
  tags: string;
  concern: string;
  color: string | null;
  snippet?: string;
  score?: number;
  matchMode?: SearchMatchMode;
}

export interface SearchThoughtRow {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  color: string | null;
  snippet?: string;
  score?: number;
  matchMode?: SearchMatchMode;
}

export interface SearchPasteRow {
  id: string;
  title: string | null;
  body: string;
  excerpt: string;
  language: string;
  createdAt: number;
  sharedAt: number | null;
  snippet?: string;
  score?: number;
  matchMode?: SearchMatchMode;
}

const searchArgs = z.object({
  search: z.string().max(200),
  tags: z.array(z.string().max(64)).max(12).optional(),
  concerns: z.array(z.string().max(64)).max(12).optional(),
  types: z.array(z.enum(["post", "thought", "paste"])).max(3).optional(),
  forms: z.array(z.string().max(32)).max(8).optional(),
  authors: z.array(z.string().max(64)).max(8).optional(),
  titles: z.array(z.string().max(120)).max(8).optional(),
  limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT),
  vectorB64: z.string().max(8192).optional(),
});

interface IndexScoreHit {
  docId: number;
  bm25: number | null;
  ftsRank: number | null;
  vecRank: number | null;
  vecDist: number | null;
}

interface SearchMetaRow {
  docId: number;
  id: string;
  itemKind: SearchItemKind;
  itemId: string;
  title: string;
  subtitle: string;
  date: string | null;
  timestamp: number;
  color: string | null;
  language: string | null;
  snippetFallback: string;
}

interface MergedHit extends SearchMetaRow {
  schema: DbSchema;
  bm25: number | null;
  ftsRank: number | null;
  vecRank: number | null;
  vecDist: number | null;
}

interface ScoredCandidate {
  docId: number;
  id: string;
  schema: DbSchema;
  itemKind: SearchItemKind;
  itemId: string;
  title: string;
  subtitle: string;
  date: string | null;
  timestamp: number;
  color: string | null;
  language: string | null;
  snippetFallback: string;
  bm25: number | null;
  vecDist: number | null;
  snippet: string;
  score: number;
  matchMode: SearchMatchMode;
}

interface PostExtraMeta {
  id: string;
  tags: string;
  concern: string;
  description: string | null;
  date: string | null;
  publishedAt: number;
  color: string | null;
  title: string;
}

interface ThoughtExtraMeta {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  color: string | null;
}

interface PasteExtraMeta {
  id: string;
  title: string | null;
  excerpt: string;
  language: string;
  createdAt: number;
  sharedAt: number | null;
}

async function findSupersededPasteIds(
  runner: SqlRunner,
  pasteIds: readonly string[],
  includePriv: boolean,
): Promise<Set<string>> {
  const superseded = new Set<string>();
  if (pasteIds.length === 0) return superseded;
  const schemas = schemasFor(runner, includePriv);
  const ph = inPlaceholders(pasteIds.length);
  for (const s of schemas) {
    const rows = await runner.query<{ parentId: string }>(
      `SELECT DISTINCT parentId FROM ${s}.paste WHERE parentId IN (${ph})`,
      pasteIds,
    );
    for (const r of rows) {
      if (r.parentId) superseded.add(r.parentId);
    }
  }
  return superseded;
}

/**
 * Run an index-only `docId` scan over `searchDocument` (`search_doc_fts` / `search_doc_vec`).
 * Selects ONLY `docId` (the `INTEGER PRIMARY KEY`) + index-cached score functions so `sqlite-mvcc`
 * never reads a single `searchDocument` base-table row or `body`/`embedding` overflow page!
 */
async function querySchemaIndexOnly(
  runner: SqlRunner,
  schema: DbSchema,
  ftsQuery: string,
  vecBlob: Uint8Array | null,
  ftsK: number,
  vecK: number,
  perSchemaLimit: number,
): Promise<IndexScoreHit[]> {
  const ftsIdx = `${schema}.search_doc_fts`;
  const vecIdx = `${schema}.search_doc_vec`;

  if (ftsQuery && vecBlob) {
    return runner.query<IndexScoreHit>(
      `SELECT docId,
              fts_bm25('${ftsIdx}', ?1) AS bm25,
              fts_rank('${ftsIdx}', ?1) AS ftsRank,
              vec_rank('${vecIdx}', ?2, ?3) AS vecRank,
              vec_distance('${vecIdx}', ?2, ?3) AS vecDist
       FROM ${schema}.searchDocument
       WHERE fts_match('${ftsIdx}', ?1, ?4) OR vec_match('${vecIdx}', ?2, ?3)
       ORDER BY hybrid_rrf(fts_rank('${ftsIdx}', ?1), vec_rank('${vecIdx}', ?2, ?3), ${RRF_K}) DESC,
                docId ASC
       LIMIT ?5`,
      [ftsQuery, vecBlob, vecK, ftsK, perSchemaLimit],
    );
  }

  if (ftsQuery) {
    return runner.query<IndexScoreHit>(
      `SELECT docId,
              fts_bm25('${ftsIdx}', ?1) AS bm25,
              fts_rank('${ftsIdx}', ?1) AS ftsRank,
              NULL AS vecRank,
              NULL AS vecDist
       FROM ${schema}.searchDocument
       WHERE fts_match('${ftsIdx}', ?1, ?2)
       ORDER BY bm25 DESC, docId ASC
       LIMIT ?3`,
      [ftsQuery, ftsK, perSchemaLimit],
    );
  }

  if (vecBlob) {
    return runner.query<IndexScoreHit>(
      `SELECT docId,
              NULL AS bm25,
              NULL AS ftsRank,
              vec_rank('${vecIdx}', ?1, ?2) AS vecRank,
              vec_distance('${vecIdx}', ?1, ?2) AS vecDist
       FROM ${schema}.searchDocument
       WHERE vec_match('${vecIdx}', ?1, ?2)
       ORDER BY vecDist ASC, docId ASC
       LIMIT ?3`,
      [vecBlob, vecK, perSchemaLimit],
    );
  }

  return [];
}

async function hydrateMetaForSchema(
  runner: SqlRunner,
  schema: DbSchema,
  hits: readonly IndexScoreHit[],
  kindFilter?: SearchItemKind,
): Promise<MergedHit[]> {
  if (hits.length === 0) return [];
  const byDocId = new Map<number, IndexScoreHit>();
  const docIds: number[] = [];
  for (const h of hits) {
    const docId = Number(h.docId);
    if (!byDocId.has(docId)) {
      byDocId.set(docId, h);
      docIds.push(docId);
    }
  }
  const ph = inPlaceholders(docIds.length);
  const kindClause = kindFilter ? ` AND itemKind = ?` : "";
  const params = kindFilter ? [...docIds, kindFilter] : docIds;
  const metaRows = await runner.query<SearchMetaRow>(
    `SELECT docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback
     FROM ${schema}.searchMeta
     WHERE docId IN (${ph})${kindClause}`,
    params,
  );
  const out: MergedHit[] = [];
  for (const m of metaRows) {
    const score = byDocId.get(Number(m.docId));
    if (!score) continue;
    out.push({
      ...m,
      docId: Number(m.docId),
      timestamp: Number(m.timestamp ?? 0),
      schema,
      bm25: score.bm25 !== null && score.bm25 !== undefined ? Number(score.bm25) : null,
      ftsRank: score.ftsRank !== null && score.ftsRank !== undefined ? Number(score.ftsRank) : null,
      vecRank: score.vecRank !== null && score.vecRank !== undefined ? Number(score.vecRank) : null,
      vecDist: score.vecDist !== null && score.vecDist !== undefined ? Number(score.vecDist) : null,
    });
  }
  return out;
}

async function queryPunctuationFallback(
  runner: SqlRunner,
  schema: DbSchema,
  rawSearch: string,
  perSchemaLimit: number,
  kindFilter?: SearchItemKind,
): Promise<MergedHit[]> {
  const pat = likeEscapePattern(rawSearch.trim());
  const kindClause = kindFilter ? `itemKind = ?4 AND ` : "";
  const limitParam = kindFilter ? `?5` : `?4`;
  const params = kindFilter
    ? [pat, pat, pat, kindFilter, perSchemaLimit]
    : [pat, pat, pat, perSchemaLimit];
  const rows = await runner.query<SearchMetaRow>(
    `SELECT docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback
     FROM ${schema}.searchMeta
     WHERE ${kindClause}(title LIKE ?1 ESCAPE '\\' OR subtitle LIKE ?2 ESCAPE '\\' OR snippetFallback LIKE ?3 ESCAPE '\\')
     ORDER BY timestamp DESC, docId ASC
     LIMIT ${limitParam}`,
    params,
  );
  return rows.map((m) => ({
    ...m,
    docId: Number(m.docId),
    timestamp: Number(m.timestamp ?? 0),
    schema,
    bm25: 1.0,
    ftsRank: 1,
    vecRank: null,
    vecDist: null,
  }));
}

/**
 * Hydrate highlighted in-body `fts_snippet` excerpts ONLY on the server/Worker (local datacenter R2)
 * for winning lexical/hybrid hits; browser WASM uses compact `searchMeta.snippetFallback` directly
 * so it never pulls multi-page essay bodies over HTTP.
 */
async function hydrateServerSnippets(
  runner: SqlRunner,
  winners: readonly ScoredCandidate[],
  ftsQuery: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (runner.isBrowser || !ftsQuery || winners.length === 0) return out;

  const bySchema = new Map<DbSchema, number[]>();
  for (const w of winners) {
    if (w.matchMode === "semantic") continue;
    const list = bySchema.get(w.schema) ?? [];
    list.push(w.docId);
    bySchema.set(w.schema, list);
  }
  for (const [schema, docIds] of bySchema.entries()) {
    const ph = inPlaceholders(docIds.length);
    const rows = await runner.query<{ id: string; snippet: string | null }>(
      `SELECT id, fts_snippet(body, ?, '', '', '…', 26) AS snippet
       FROM ${schema}.searchDocument
       WHERE docId IN (${ph})`,
      [ftsQuery, ...docIds],
    );
    for (const r of rows) {
      if (r.snippet) out.set(r.id, r.snippet);
    }
  }
  return out;
}

function matchesAllTitles(title: string, titles: readonly string[]): boolean {
  if (titles.length === 0) return true;
  const hay = (title || "").toLowerCase();
  for (const phrase of titles) {
    const words = phrase.toLowerCase().split(/\s+/u).filter(Boolean);
    for (const w of words) {
      if (!hay.includes(w)) return false;
    }
  }
  return true;
}

async function resolveAllowedDocIdsForFilters(
  runner: SqlRunner,
  filters: NormalizedSearchFilters,
  includePriv: boolean,
): Promise<{ constrained: boolean; ids: Set<string> }> {
  const schemas = schemasFor(runner, includePriv);
  let intersection: Set<string> | null = null;

  const intersect = (matches: Set<string>): boolean => {
    if (intersection === null) {
      intersection = matches;
    } else {
      const next = new Set<string>();
      for (const id of intersection) {
        if (matches.has(id)) next.add(id);
      }
      intersection = next;
    }
    return intersection.size > 0;
  };

  // `tag:` filters (AND semantics across post subjects/concerns and thought hashtags).
  for (const tag of filters.tags) {
    const matches = new Set<string>();
    for (const facet of ["tag", "concern"] as const) {
      const postRows = await runner.query<{ postId: string }>(
        `SELECT DISTINCT postId FROM main.postFacet WHERE facet = ? AND value = ?`,
        [facet, tag],
      );
      for (const r of postRows) {
        if (r.postId) matches.add(`post:${r.postId}`);
      }
    }
    for (const s of schemas) {
      const tagRow = await runner.queryOne<{ id: string }>(
        `SELECT id FROM ${s}.tag WHERE normalizedName = ?`,
        [tag],
      );
      if (!tagRow?.id) continue;
      const thoughtRows = await runner.query<{ thoughtId: string }>(
        `SELECT DISTINCT thoughtId FROM ${s}.thoughtTag WHERE tagId = ?`,
        [tagRow.id],
      );
      for (const r of thoughtRows) {
        if (r.thoughtId) matches.add(`thought:${r.thoughtId}`);
      }
    }
    if (!intersect(matches)) return { constrained: true, ids: new Set() };
  }

  // `concern:` filters (AND semantics strictly over `postFacet.facet = 'concern'`).
  for (const concern of filters.concerns) {
    const matches = new Set<string>();
    const postRows = await runner.query<{ postId: string }>(
      `SELECT DISTINCT postId FROM main.postFacet WHERE facet = 'concern' AND value = ?`,
      [concern],
    );
    for (const r of postRows) {
      if (r.postId) matches.add(`post:${r.postId}`);
    }
    if (!intersect(matches)) return { constrained: true, ids: new Set() };
  }

  // `form:` filters (OR across selected forms, since each post has one form).
  if (filters.forms.length > 0) {
    const matches = new Set<string>();
    const ph = inPlaceholders(filters.forms.length);
    const postRows = await runner.query<{ id: string }>(
      `SELECT id FROM main.post WHERE LOWER(form) IN (${ph})`,
      filters.forms,
    );
    for (const r of postRows) {
      if (r.id) matches.add(`post:${r.id}`);
    }
    if (!intersect(matches)) return { constrained: true, ids: new Set() };
  }

  // `author:` filters (AND across selected post authors, matching id or displayName).
  for (const author of filters.authors) {
    const matches = new Set<string>();
    const authorRows = await runner.query<{ id: string }>(
      `SELECT id FROM main.author WHERE LOWER(id) = ? OR LOWER(displayName) = ?`,
      [author, author],
    );
    const authorIds = authorRows.length > 0 ? authorRows.map((a) => a.id) : [author];
    const ph = inPlaceholders(authorIds.length);
    const postRows = await runner.query<{ postId: string }>(
      `SELECT DISTINCT postId FROM main.postAuthor WHERE authorId IN (${ph})`,
      authorIds,
    );
    for (const r of postRows) {
      if (r.postId) matches.add(`post:${r.postId}`);
    }
    if (!intersect(matches)) return { constrained: true, ids: new Set() };
  }

  return intersection === null
    ? { constrained: false, ids: new Set() }
    : { constrained: true, ids: intersection };
}

async function queryFacetOnlyCandidates(
  runner: SqlRunner,
  allowedDocIds: ReadonlySet<string> | null,
  allowedKinds: readonly SearchItemKind[] | null,
  titles: readonly string[],
  limit: number,
  includePriv: boolean,
): Promise<ScoredCandidate[]> {
  if (allowedDocIds !== null && allowedDocIds.size === 0) return [];
  const schemas = schemasFor(runner, includePriv);
  const byId = new Map<string, SearchMetaRow & { schema: DbSchema }>();

  if (allowedDocIds !== null) {
    const ids = [...allowedDocIds];
    const BATCH = 120;
    const kindClause =
      allowedKinds && allowedKinds.length > 0 ? ` AND itemKind IN (${inPlaceholders(allowedKinds.length)})` : "";
    for (const s of schemas) {
      for (let i = 0; i < ids.length; i += BATCH) {
        const slice = ids.slice(i, i + BATCH);
        const ph = inPlaceholders(slice.length);
        const params = allowedKinds && allowedKinds.length > 0 ? [...slice, ...allowedKinds] : slice;
        const rows = await runner.query<SearchMetaRow>(
          `SELECT docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback
           FROM ${s}.searchMeta
           WHERE id IN (${ph})${kindClause}`,
          params,
        );
        for (const m of rows) {
          if (!matchesAllTitles(m.title, titles)) continue;
          if (!byId.has(m.id)) {
            byId.set(m.id, { ...m, docId: Number(m.docId), timestamp: Number(m.timestamp ?? 0), schema: s });
          }
        }
      }
    }
  } else {
    // Pure `type:` and/or `title:` browse directly over compact `searchMeta`.
    const whereParts: string[] = [];
    const baseParams: Array<string | number> = [];
    if (allowedKinds && allowedKinds.length > 0) {
      whereParts.push(`itemKind IN (${inPlaceholders(allowedKinds.length)})`);
      baseParams.push(...allowedKinds);
    }
    const titleWords = titles.flatMap((phrase) => phrase.toLowerCase().split(/\s+/u).filter(Boolean));
    for (const word of titleWords) {
      whereParts.push(`LOWER(title) LIKE ? ESCAPE '\\'`);
      baseParams.push(likeEscapePattern(word));
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const fetchLimit = limit + 24;
    for (const s of schemas) {
      const rows = await runner.query<SearchMetaRow>(
        `SELECT docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback
         FROM ${s}.searchMeta
         ${whereSql}
         ORDER BY timestamp DESC, docId ASC
         LIMIT ?`,
        [...baseParams, fetchLimit],
      );
      for (const m of rows) {
        if (!byId.has(m.id)) {
          byId.set(m.id, { ...m, docId: Number(m.docId), timestamp: Number(m.timestamp ?? 0), schema: s });
        }
      }
    }
  }

  const pasteIds = [...byId.values()]
    .filter((r) => r.itemKind === "paste")
    .map((r) => r.itemId);
  const superseded = await findSupersededPasteIds(runner, pasteIds, includePriv);

  const matchMode: SearchMatchMode = titles.length > 0 ? "lexical" : "tag";
  return [...byId.values()]
    .filter((m) => !(m.itemKind === "paste" && superseded.has(m.itemId)))
    .sort((a, b) => b.timestamp - a.timestamp || a.itemId.localeCompare(b.itemId))
    .slice(0, limit + 1)
    .map((m) => ({
      docId: m.docId,
      id: m.id,
      schema: m.schema,
      itemKind: m.itemKind,
      itemId: m.itemId,
      title: m.title,
      subtitle: m.subtitle,
      date: m.date,
      timestamp: m.timestamp,
      color: m.color,
      language: m.language,
      snippetFallback: m.snippetFallback,
      bm25: null,
      vecDist: null,
      snippet: "",
      score: 1,
      matchMode,
    }));
}

/**
 * Merge and globally re-rank `main` + optional `priv` search candidates using Reciprocal Rank
 * Fusion (RRF) over global BM25 and cosine distance rankings, dropping superseded pastes and
 * distant vector-only noise. Supports structured facet filtering (`tag`, `concern`, `type`,
 * `form`, `author`, `title`) both standalone and combined with hybrid FTS+vector queries.
 */
async function collectScoredCandidates(
  runner: SqlRunner,
  rawSearch: string,
  limit: number,
  vectorB64: string | undefined,
  includePriv: boolean,
  kindFilter?: SearchItemKind,
  rawFilters?: SearchFilters,
): Promise<ScoredCandidate[]> {
  const trimmed = rawSearch.trim();
  const filters = normalizeSearchFilters(rawFilters);
  const hasFilters = hasActiveSearchFilters(filters);
  if (!trimmed && !hasFilters) return [];

  // Reconcile fixed kindFilter (e.g. `searchPostsQuery`) with user-selected `type:` facet(s).
  let allowedKinds: SearchItemKind[] | null = null;
  if (kindFilter && filters.types.length > 0) {
    if (!filters.types.includes(kindFilter)) return [];
    allowedKinds = [kindFilter];
  } else if (kindFilter) {
    allowedKinds = [kindFilter];
  } else if (filters.types.length > 0) {
    allowedKinds = filters.types;
  }
  const allowedKindSet = allowedKinds ? new Set<SearchItemKind>(allowedKinds) : null;

  const docConstraint = await resolveAllowedDocIdsForFilters(runner, filters, includePriv);
  if (docConstraint.constrained && docConstraint.ids.size === 0) return [];
  const allowedDocIds = docConstraint.constrained ? docConstraint.ids : null;

  if (!trimmed) {
    return queryFacetOnlyCandidates(runner, allowedDocIds, allowedKinds, filters.titles, limit, includePriv);
  }

  const ftsQuery = buildFtsQuery(trimmed);
  const vecBlob = vectorB64 ? base64ToVector(vectorB64) : null;

  // Widen index-only candidate budget when post-filtering by facets/kind/title on `searchMeta`.
  const hasPostFilter = allowedKindSet !== null || allowedDocIds !== null || filters.titles.length > 0;
  const ftsK = hasPostFilter ? Math.min(Math.max(limit * 4, 120), 200) : Math.min(Math.max(limit + 8, 16), 96);
  const vecK = hasPostFilter ? Math.min(Math.max(limit * 3, 80), 140) : Math.min(Math.max(limit + 4, 14), 64);
  const perSchemaLimit = hasPostFilter
    ? Math.min(Math.max(limit * 4, 160), 240)
    : Math.min(Math.max(limit + 8, 20), 96);
  const schemas = schemasFor(runner, includePriv);
  const singleKind = allowedKinds && allowedKinds.length === 1 ? allowedKinds[0] : undefined;

  const byKey = new Map<string, MergedHit>();
  for (const s of schemas) {
    let merged: MergedHit[];
    if (!ftsQuery && !vecBlob) {
      merged = await queryPunctuationFallback(runner, s, trimmed, perSchemaLimit, singleKind);
    } else {
      const idxHits = await querySchemaIndexOnly(runner, s, ftsQuery, vecBlob, ftsK, vecK, perSchemaLimit);
      // Pre-prune weak vector-only hits BEFORE reading `searchMeta`!
      const viable = idxHits.filter((h) => {
        const hasLex = h.ftsRank !== null && h.ftsRank !== undefined;
        const dist = h.vecDist !== null && h.vecDist !== undefined ? Number(h.vecDist) : null;
        const hasStrongVec = dist !== null && Number.isFinite(dist) && dist <= MAX_SEMANTIC_ONLY_DISTANCE;
        return hasLex || hasStrongVec;
      });
      merged = await hydrateMetaForSchema(runner, s, viable, singleKind);
    }
    for (const r of merged) {
      if (allowedKindSet && !allowedKindSet.has(r.itemKind)) continue;
      if (allowedDocIds && !allowedDocIds.has(r.id)) continue;
      if (!matchesAllTitles(r.title, filters.titles)) continue;
      if (!byKey.has(r.id)) byKey.set(r.id, r);
    }
  }
  if (byKey.size === 0) return [];

  // Filter out superseded pastes using targeted lookup only when pastes are present.
  const pasteIds = [...byKey.values()]
    .filter((r) => r.itemKind === "paste")
    .map((r) => r.itemId);
  const superseded = await findSupersededPasteIds(runner, pasteIds, includePriv);

  const filtered: MergedHit[] = [];
  for (const r of byKey.values()) {
    if (r.itemKind === "paste" && superseded.has(r.itemId)) continue;
    filtered.push(r);
  }
  if (filtered.length === 0) return [];

  // Compute global cross-schema FTS rank (by bm25 DESC) and Vector rank (by vecDist ASC)
  const lexicalSorted = filtered
    .filter((r) => r.ftsRank !== null)
    .sort((a, b) => Number(b.bm25 ?? 0) - Number(a.bm25 ?? 0) || b.timestamp - a.timestamp);
  const globalFtsRank = new Map<string, number>();
  for (let i = 0; i < lexicalSorted.length; i++) {
    globalFtsRank.set(lexicalSorted[i].id, i + 1);
  }

  const semanticSorted = filtered
    .filter((r) => r.vecDist !== null && r.vecDist <= MAX_SEMANTIC_ONLY_DISTANCE)
    .sort((a, b) => Number(a.vecDist ?? 2) - Number(b.vecDist ?? 2) || b.timestamp - a.timestamp);
  const globalVecRank = new Map<string, number>();
  for (let i = 0; i < semanticSorted.length; i++) {
    globalVecRank.set(semanticSorted[i].id, i + 1);
  }

  const lowerPhrase = trimmed.toLowerCase();

  const scored: ScoredCandidate[] = filtered.map((r) => {
    const fRank = globalFtsRank.get(r.id) ?? null;
    const vRank = globalVecRank.get(r.id) ?? null;
    const bm25 = fRank !== null ? Number(r.bm25 ?? 0) : null;
    const vecDist = r.vecDist;
    const matchMode: SearchMatchMode =
      fRank !== null && vRank !== null ? "hybrid" : fRank !== null ? "lexical" : "semantic";

    let score =
      (fRank !== null ? 1 / (RRF_K + fRank) : 0) +
      (vRank !== null ? 1 / (RRF_K + vRank) : 0);

    const lowerTitle = (r.title || "").toLowerCase();
    if (lowerTitle && lowerPhrase) {
      if (lowerTitle === lowerPhrase) score += 0.025;
      else if (lowerTitle.startsWith(lowerPhrase)) score += 0.012;
      else if (lowerTitle.includes(lowerPhrase)) score += 0.006;
    }

    return {
      docId: r.docId,
      id: r.id,
      schema: r.schema,
      itemKind: r.itemKind,
      itemId: r.itemId,
      title: r.title,
      subtitle: r.subtitle,
      date: r.date,
      timestamp: r.timestamp,
      color: r.color,
      language: r.language,
      snippetFallback: r.snippetFallback,
      bm25,
      vecDist,
      snippet: "",
      score,
      matchMode,
    };
  });

  const winners = scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.bm25 ?? -1) - Number(a.bm25 ?? -1) ||
        b.timestamp - a.timestamp ||
        a.itemId.localeCompare(b.itemId),
    )
    .slice(0, limit + 1);

  const snippets = await hydrateServerSnippets(runner, winners, ftsQuery);
  for (const w of winners) {
    w.snippet = snippets.get(w.id) ?? "";
  }
  return winners;
}

async function collectFacetCatalog(runner: SqlRunner): Promise<SearchFacetCatalog> {
  const byTag = new Map<
    string,
    {
      label: string;
      postIds: Set<string>;
      thoughtIds: Set<string>;
      facets: Set<"tag" | "concern" | "thought">;
    }
  >();
  const concernPosts = new Map<string, Set<string>>();

  const ensureTag = (rawTag: string, label?: string) => {
    const key = rawTag.trim().replace(/^#+/u, "").toLowerCase();
    if (!key) return null;
    let entry = byTag.get(key);
    if (!entry) {
      entry = {
        label: (label || key).trim().replace(/^#+/u, "") || key,
        postIds: new Set(),
        thoughtIds: new Set(),
        facets: new Set(),
      };
      byTag.set(key, entry);
    }
    return entry;
  };

  const facetRows = await runner.query<{ facet: string; value: string; postId: string }>(
    `SELECT facet, value, postId
     FROM main.postFacet
     WHERE facet IN ('tag', 'concern')`,
  );
  for (const row of facetRows) {
    const entry = ensureTag(row.value);
    if (!entry) continue;
    entry.postIds.add(row.postId);
    if (row.facet === "tag" || row.facet === "concern") {
      entry.facets.add(row.facet);
    }
    if (row.facet === "concern") {
      const key = row.value.trim().toLowerCase();
      if (key) {
        let set = concernPosts.get(key);
        if (!set) {
          set = new Set();
          concernPosts.set(key, set);
        }
        set.add(row.postId);
      }
    }
  }

  const schemas = schemasFor(runner, runner.admin);
  for (const s of schemas) {
    const tagRows = await runner.query<{ id: string; name: string; normalizedName: string }>(
      `SELECT id, name, normalizedName FROM ${s}.tag`,
    );
    if (tagRows.length === 0) continue;
    const tagById = new Map(tagRows.map((t) => [t.id, t]));
    const linkRows = await runner.query<{ tagId: string; thoughtId: string }>(
      `SELECT tagId, thoughtId FROM ${s}.thoughtTag`,
    );
    for (const link of linkRows) {
      const t = tagById.get(link.tagId);
      if (!t) continue;
      const entry = ensureTag(t.normalizedName, t.name);
      if (!entry) continue;
      entry.thoughtIds.add(link.thoughtId);
      entry.facets.add("thought");
    }
  }

  const tags: SearchTagOption[] = [];
  for (const [tag, entry] of byTag.entries()) {
    const postCount = entry.postIds.size;
    const thoughtCount = entry.thoughtIds.size;
    const count = postCount + thoughtCount;
    if (count === 0) continue;
    tags.push({
      tag,
      label: entry.label,
      count,
      postCount,
      thoughtCount,
      facets: [...entry.facets],
    });
  }
  tags.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  const concerns: SearchFacetValueOption[] = [...concernPosts.entries()]
    .map(([value, ids]) => ({ value, label: value, count: ids.size }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));

  const formRows = await runner.query<{ form: string; c: number }>(
    `SELECT LOWER(form) AS form, COUNT(*) AS c
     FROM main.post
     WHERE form IS NOT NULL AND form != ''
     GROUP BY LOWER(form)`,
  );
  const forms: SearchFacetValueOption[] = formRows
    .map((r) => ({ value: r.form, label: r.form, count: Number(r.c) }))
    .filter((r) => r.value && r.count > 0)
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));

  const authorRows = await runner.query<{ id: string; displayName: string; c: number }>(
    `SELECT a.id AS id, a.displayName AS displayName, COUNT(DISTINCT pa.postId) AS c
     FROM main.author a
     INNER JOIN main.postAuthor pa ON pa.authorId = a.id
     GROUP BY a.id, a.displayName`,
  );
  const authors: SearchFacetValueOption[] = authorRows
    .map((r) => ({
      value: r.id.toLowerCase(),
      label: r.displayName || r.id,
      count: Number(r.c),
    }))
    .filter((r) => r.value && r.count > 0)
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));

  const typeCounts = new Map<SearchItemKind, number>([
    ["post", 0],
    ["thought", 0],
    ["paste", 0],
  ]);
  for (const s of schemas) {
    const kindRows = await runner.query<{ itemKind: SearchItemKind; c: number }>(
      `SELECT itemKind, COUNT(*) AS c FROM ${s}.searchMeta GROUP BY itemKind`,
    );
    for (const r of kindRows) {
      if (VALID_ITEM_KINDS.has(r.itemKind)) {
        typeCounts.set(r.itemKind, (typeCounts.get(r.itemKind) ?? 0) + Number(r.c));
      }
    }
  }
  const types: SearchFacetValueOption[] = (["post", "thought", "paste"] as const).map((kind) => ({
    value: kind,
    label: kind,
    count: typeCounts.get(kind) ?? 0,
  }));

  return { tags, concerns, forms, authors, types };
}

/** Complete facet catalog for `/search` typeahead (`tag`, `concern`, `type`, `form`, `author`). */
export const searchFacetsQuery = defineSqlQuery({
  name: "searchFacets",
  tables: ["postFacet", "tag", "thoughtTag", "post", "author", "postAuthor", "searchMeta"],
  empty: EMPTY_FACET_CATALOG,
  parseArgs: (raw) => z.object({ enabled: z.boolean().optional() }).parse(raw),
  run: async (runner, args) => {
    if (args.enabled === false) return EMPTY_FACET_CATALOG;
    return collectFacetCatalog(runner);
  },
});

/** Tag catalog across post subjects/concerns (`postFacet`) and thought hashtags (`tag`/`thoughtTag`). */
export const searchTagsQuery = defineSqlQuery({
  name: "searchTags",
  tables: ["postFacet", "tag", "thoughtTag"],
  empty: [] as SearchTagOption[],
  parseArgs: (raw) => z.object({ enabled: z.boolean().optional() }).parse(raw),
  run: async (runner, args) => {
    if (args.enabled === false) return [];
    return (await collectFacetCatalog(runner)).tags;
  },
});

/** Unified hybrid search across posts, thoughts, and pastes using index-only scan + `searchMeta`. */
export const hybridSearchQuery = defineSqlQuery({
  name: "hybridSearch",
  tables: ["searchDocument", "searchMeta", "postFacet", "tag", "thoughtTag", "post", "postAuthor"],
  empty: [] as HybridSearchRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, tags, concerns, types, forms, authors, titles, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(
      runner,
      search,
      limit,
      vectorB64,
      runner.admin,
      undefined,
      { tags, concerns, types, forms, authors, titles },
    );
    return candidates.map((c) => ({
      kind: c.itemKind,
      id: c.itemId,
      title: c.title,
      subtitle: c.subtitle,
      body: c.snippet || c.snippetFallback || c.subtitle,
      snippet: c.snippet,
      date: c.date,
      timestamp: c.timestamp,
      color: c.color,
      language: c.language,
      score: c.score,
      bm25: c.bm25,
      vecDist: c.vecDist,
      matchMode: c.matchMode,
    }));
  },
});

export const searchPostsQuery = defineSqlQuery({
  name: "searchPosts",
  tables: ["searchDocument", "searchMeta", "post", "postFacet", "postAuthor"],
  empty: [] as SearchPostRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, tags, concerns, forms, authors, titles, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(
      runner,
      search,
      limit,
      vectorB64,
      false,
      "post",
      { tags, concerns, forms, authors, titles },
    );
    if (candidates.length === 0) return [];
    const metaById = await queryMapByIds<PostExtraMeta>(
      runner,
      "post",
      "id, title, date, publishedAt, description, tags, concern, color",
      candidates.map((c) => c.itemId),
      false,
    );
    const out: SearchPostRow[] = [];
    for (const c of candidates) {
      const m = metaById.get(c.itemId);
      if (!m) continue;
      out.push({
        id: m.id,
        title: m.title,
        date: m.date ?? "",
        publishedAt: Number(m.publishedAt),
        description: m.description,
        body: c.snippet || c.snippetFallback || m.description || "",
        tags: m.tags,
        concern: m.concern,
        color: m.color,
        snippet: c.snippet,
        score: c.score,
        matchMode: c.matchMode,
      });
    }
    return out;
  },
});

export const searchThoughtsQuery = defineSqlQuery({
  name: "searchThoughts",
  tables: ["searchDocument", "searchMeta", "thought", "tag", "thoughtTag"],
  empty: [] as SearchThoughtRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, tags, titles, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(
      runner,
      search,
      limit,
      vectorB64,
      runner.admin,
      "thought",
      { tags, titles },
    );
    if (candidates.length === 0) return [];
    const metaById = await queryMapByIds<ThoughtExtraMeta>(
      runner,
      "thought",
      "id, body, createdAt, updatedAt, color",
      candidates.map((c) => c.itemId),
    );
    const out: SearchThoughtRow[] = [];
    for (const c of candidates) {
      const m = metaById.get(c.itemId);
      if (!m) continue;
      out.push({
        id: m.id,
        body: m.body,
        createdAt: Number(m.createdAt),
        updatedAt: Number(m.updatedAt),
        color: m.color,
        snippet: c.snippet,
        score: c.score,
        matchMode: c.matchMode,
      });
    }
    return out;
  },
});

export const searchPastesQuery = defineSqlQuery({
  name: "searchPastes",
  tables: ["searchDocument", "searchMeta", "paste"],
  empty: [] as SearchPasteRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, runner.admin, "paste");
    if (candidates.length === 0) return [];
    const metaById = await queryMapByIds<PasteExtraMeta>(
      runner,
      "paste",
      "id, title, excerpt, language, createdAt, sharedAt",
      candidates.map((c) => c.itemId),
    );
    const out: SearchPasteRow[] = [];
    for (const c of candidates) {
      const m = metaById.get(c.itemId);
      if (!m) continue;
      out.push({
        id: m.id,
        title: m.title,
        body: c.snippet || c.snippetFallback || m.excerpt,
        excerpt: m.excerpt,
        language: m.language,
        createdAt: Number(m.createdAt),
        sharedAt: m.sharedAt,
        snippet: c.snippet,
        score: c.score,
        matchMode: c.matchMode,
      });
    }
    return out;
  },
});
