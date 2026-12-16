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

export interface SearchTagOption {
  tag: string;
  label: string;
  count: number;
  postCount: number;
  thoughtCount: number;
  facets: Array<"tag" | "concern" | "thought">;
}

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

async function resolveAllowedDocIdsForTags(
  runner: SqlRunner,
  tags: readonly string[],
  includePriv: boolean,
): Promise<Set<string>> {
  const schemas = schemasFor(runner, includePriv);
  let intersection: Set<string> | null = null;

  for (const tag of tags) {
    const matches = new Set<string>();

    // Match posts via `post_facet_by_value` index (both subject `tag` and thematic `concern`).
    for (const facet of ["tag", "concern"] as const) {
      const postRows = await runner.query<{ postId: string }>(
        `SELECT DISTINCT postId FROM main.postFacet WHERE facet = ? AND value = ?`,
        [facet, tag],
      );
      for (const r of postRows) {
        if (r.postId) matches.add(`post:${r.postId}`);
      }
    }

    // Match thoughts via `tag_normalized_name` -> `thought_tag_by_tag` across visible schemas.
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

    if (intersection === null) {
      intersection = matches;
    } else {
      const next = new Set<string>();
      for (const id of intersection) {
        if (matches.has(id)) next.add(id);
      }
      intersection = next;
    }
    if (intersection.size === 0) return intersection;
  }

  return intersection ?? new Set<string>();
}

async function queryTagOnlyCandidates(
  runner: SqlRunner,
  allowedDocIds: ReadonlySet<string>,
  limit: number,
  includePriv: boolean,
  kindFilter?: SearchItemKind,
): Promise<ScoredCandidate[]> {
  if (allowedDocIds.size === 0) return [];
  const schemas = schemasFor(runner, includePriv);
  const ids = [...allowedDocIds];
  const byId = new Map<string, SearchMetaRow & { schema: DbSchema }>();

  // Batch `IN (...)` lookups in chunks of 120 to stay well within SQL parameter budgets.
  const BATCH = 120;
  for (const s of schemas) {
    for (let i = 0; i < ids.length; i += BATCH) {
      const slice = ids.slice(i, i + BATCH);
      const ph = inPlaceholders(slice.length);
      const kindClause = kindFilter ? ` AND itemKind = ?` : "";
      const params = kindFilter ? [...slice, kindFilter] : slice;
      const rows = await runner.query<SearchMetaRow>(
        `SELECT docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback
         FROM ${s}.searchMeta
         WHERE id IN (${ph})${kindClause}`,
        params,
      );
      for (const m of rows) {
        if (!byId.has(m.id)) {
          byId.set(m.id, { ...m, docId: Number(m.docId), timestamp: Number(m.timestamp ?? 0), schema: s });
        }
      }
    }
  }

  return [...byId.values()]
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
      matchMode: "tag" as const,
    }));
}

/**
 * Merge and globally re-rank `main` + optional `priv` search candidates using Reciprocal Rank
 * Fusion (RRF) over global BM25 and cosine distance rankings, dropping superseded pastes and
 * distant vector-only noise. Supports optional multi-tag AND filtering (both tag-only browsing
 * and tag-scoped hybrid FTS+vector search).
 */
async function collectScoredCandidates(
  runner: SqlRunner,
  rawSearch: string,
  limit: number,
  vectorB64: string | undefined,
  includePriv: boolean,
  kindFilter?: SearchItemKind,
  rawTags?: readonly string[],
): Promise<ScoredCandidate[]> {
  const trimmed = rawSearch.trim();
  const tags = normalizeSearchTags(rawTags);
  if (!trimmed && tags.length === 0) return [];

  let allowedDocIds: Set<string> | null = null;
  if (tags.length > 0) {
    allowedDocIds = await resolveAllowedDocIdsForTags(runner, tags, includePriv);
    if (allowedDocIds.size === 0) return [];
    if (!trimmed) {
      return queryTagOnlyCandidates(runner, allowedDocIds, limit, includePriv, kindFilter);
    }
  }

  const ftsQuery = buildFtsQuery(trimmed);
  const vecBlob = vectorB64 ? base64ToVector(vectorB64) : null;

  // Widen index-only candidate budget when post-filtering by kind or tags on `searchMeta`.
  const hasPostFilter = Boolean(kindFilter) || allowedDocIds !== null;
  const ftsK = hasPostFilter ? Math.min(Math.max(limit * 4, 96), 160) : Math.min(Math.max(limit + 8, 16), 96);
  const vecK = hasPostFilter ? Math.min(Math.max(limit * 3, 64), 120) : Math.min(Math.max(limit + 4, 14), 64);
  const perSchemaLimit = hasPostFilter
    ? Math.min(Math.max(limit * 4, 128), 200)
    : Math.min(Math.max(limit + 8, 20), 96);
  const schemas = schemasFor(runner, includePriv);

  const byKey = new Map<string, MergedHit>();
  for (const s of schemas) {
    let merged: MergedHit[];
    if (!ftsQuery && !vecBlob) {
      merged = await queryPunctuationFallback(runner, s, trimmed, perSchemaLimit, kindFilter);
    } else {
      const idxHits = await querySchemaIndexOnly(runner, s, ftsQuery, vecBlob, ftsK, vecK, perSchemaLimit);
      // Pre-prune weak vector-only hits BEFORE reading `searchMeta`!
      const viable = idxHits.filter((h) => {
        const hasLex = h.ftsRank !== null && h.ftsRank !== undefined;
        const dist = h.vecDist !== null && h.vecDist !== undefined ? Number(h.vecDist) : null;
        const hasStrongVec = dist !== null && Number.isFinite(dist) && dist <= MAX_SEMANTIC_ONLY_DISTANCE;
        return hasLex || hasStrongVec;
      });
      merged = await hydrateMetaForSchema(runner, s, viable, kindFilter);
    }
    for (const r of merged) {
      if (allowedDocIds && !allowedDocIds.has(r.id)) continue;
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

/** Tag catalog across post subjects/concerns (`postFacet`) and thought hashtags (`tag`/`thoughtTag`). */
export const searchTagsQuery = defineSqlQuery({
  name: "searchTags",
  tables: ["postFacet", "tag", "thoughtTag"],
  empty: [] as SearchTagOption[],
  parseArgs: (raw) => z.object({ enabled: z.boolean().optional() }).parse(raw),
  run: async (runner, args) => {
    if (args.enabled === false) return [];
    const byTag = new Map<
      string,
      {
        label: string;
        postIds: Set<string>;
        thoughtIds: Set<string>;
        facets: Set<"tag" | "concern" | "thought">;
      }
    >();

    const ensure = (rawTag: string, label?: string) => {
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
      const entry = ensure(row.value);
      if (!entry) continue;
      entry.postIds.add(row.postId);
      if (row.facet === "tag" || row.facet === "concern") {
        entry.facets.add(row.facet);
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
        const entry = ensure(t.normalizedName, t.name);
        if (!entry) continue;
        entry.thoughtIds.add(link.thoughtId);
        entry.facets.add("thought");
      }
    }

    const out: SearchTagOption[] = [];
    for (const [tag, entry] of byTag.entries()) {
      const postCount = entry.postIds.size;
      const thoughtCount = entry.thoughtIds.size;
      const count = postCount + thoughtCount;
      if (count === 0) continue;
      out.push({
        tag,
        label: entry.label,
        count,
        postCount,
        thoughtCount,
        facets: [...entry.facets],
      });
    }
    return out.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  },
});

/** Unified hybrid search across posts, thoughts, and pastes using index-only scan + `searchMeta`. */
export const hybridSearchQuery = defineSqlQuery({
  name: "hybridSearch",
  tables: ["searchDocument", "searchMeta", "postFacet", "tag", "thoughtTag"],
  empty: [] as HybridSearchRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, tags, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, runner.admin, undefined, tags);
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
  tables: ["searchDocument", "searchMeta", "post", "postFacet"],
  empty: [] as SearchPostRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, tags, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, false, "post", tags);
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
  run: async (runner, { search, tags, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, runner.admin, "thought", tags);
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
