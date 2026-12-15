// Native hybrid Full-Text (BM25 + Block-Max WAND) and Vector (IVF-f16 cosine) search queries
// backed by `sqlite-mvcc`'s `searchDocument` table (`search_doc_fts` + `search_doc_vec`) across
// `main` (public) and attached `priv` (admin-only).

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

export type SearchMatchMode = "hybrid" | "lexical" | "semantic";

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
  limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT),
  vectorB64: z.string().max(8192).optional(),
});

interface RawSearchHit {
  id: string;
  itemKind: SearchItemKind;
  itemId: string;
  title: string;
  meta: string;
  rank: number;
  bm25: number | null;
  ftsRank: number | null;
  vecRank: number | null;
  vecDist: number | null;
  schema?: DbSchema;
}

interface ScoredCandidate {
  id: string;
  schema: DbSchema;
  itemKind: SearchItemKind;
  itemId: string;
  title: string;
  meta: string;
  rank: number;
  bm25: number | null;
  vecDist: number | null;
  snippet: string;
  score: number;
  matchMode: SearchMatchMode;
}

interface PostDisplayMeta {
  id: string;
  title: string;
  date: string | null;
  publishedAt: number;
  description: string | null;
  tags: string;
  concern: string;
  color: string | null;
}

interface ThoughtDisplayMeta {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  color: string | null;
}

interface PasteDisplayMeta {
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

async function querySchemaCandidates(
  runner: SqlRunner,
  schema: DbSchema,
  rawSearch: string,
  ftsQuery: string,
  vecBlob: Uint8Array | null,
  ftsK: number,
  vecK: number,
  perSchemaLimit: number,
  kindFilter?: SearchItemKind,
): Promise<RawSearchHit[]> {
  const ftsIdx = `${schema}.search_doc_fts`;
  const vecIdx = `${schema}.search_doc_vec`;
  const kindWhere = kindFilter ? ` AND itemKind = ?` : "";

  if (ftsQuery && vecBlob) {
    // True native Hybrid Search (`USING HYBRID INDEX (search_doc_fts OR search_doc_vec)`).
    // Omits `body` / `fts_snippet` during candidate ranking so we never fault overflow pages for
    // discarded or vector-only candidates; winning snippets are hydrated separately after LIMIT.
    const ftsPred = kindFilter
      ? `fts_match('${ftsIdx}', ?1)`
      : `fts_match('${ftsIdx}', ?1, ?4)`;
    const params = kindFilter
      ? [ftsQuery, vecBlob, vecK, kindFilter, perSchemaLimit]
      : [ftsQuery, vecBlob, vecK, ftsK, perSchemaLimit];
    const kindClause = kindFilter ? `itemKind = ?4 AND ` : "";
    const limitParam = `?5`;
    return runner.query<RawSearchHit>(
      `SELECT id, itemKind, itemId, title, meta, rank,
              fts_bm25('${ftsIdx}', ?1) AS bm25,
              fts_rank('${ftsIdx}', ?1) AS ftsRank,
              vec_rank('${vecIdx}', ?2, ?3) AS vecRank,
              vec_distance('${vecIdx}', ?2, ?3) AS vecDist
       FROM ${schema}.searchDocument
       WHERE ${kindClause}(${ftsPred} OR vec_match('${vecIdx}', ?2, ?3))
       ORDER BY hybrid_rrf(fts_rank('${ftsIdx}', ?1), vec_rank('${vecIdx}', ?2, ?3), ${RRF_K}) DESC,
                rank DESC, id ASC
       LIMIT ${limitParam}`,
      params,
    );
  }

  if (ftsQuery) {
    // Fast lexical search with BM25 + Block-Max WAND top-K skipping when unfiltered
    const ftsPred = kindFilter
      ? `itemKind = ?2 AND fts_match('${ftsIdx}', ?1)`
      : `fts_match('${ftsIdx}', ?1, ?2)`;
    const params = kindFilter
      ? [ftsQuery, kindFilter, perSchemaLimit]
      : [ftsQuery, ftsK, perSchemaLimit];
    return runner.query<RawSearchHit>(
      `SELECT id, itemKind, itemId, title, meta, rank,
              fts_bm25('${ftsIdx}', ?1) AS bm25,
              fts_rank('${ftsIdx}', ?1) AS ftsRank,
              NULL AS vecRank,
              NULL AS vecDist
       FROM ${schema}.searchDocument
       WHERE ${ftsPred}
       ORDER BY bm25 DESC, rank DESC, id ASC
       LIMIT ?3`,
      params,
    );
  }

  if (vecBlob) {
    const params = kindFilter
      ? [vecBlob, vecK, kindFilter, perSchemaLimit]
      : [vecBlob, vecK, perSchemaLimit];
    const limitParam = kindFilter ? `?4` : `?3`;
    return runner.query<RawSearchHit>(
      `SELECT id, itemKind, itemId, title, meta, rank,
              NULL AS bm25,
              NULL AS ftsRank,
              vec_rank('${vecIdx}', ?1, ?2) AS vecRank,
              vec_distance('${vecIdx}', ?1, ?2) AS vecDist
       FROM ${schema}.searchDocument
       WHERE vec_match('${vecIdx}', ?1, ?2)${kindWhere}
       ORDER BY vecDist ASC, rank DESC, id ASC
       LIMIT ${limitParam}`,
      params,
    );
  }

  // Single-character or punctuation-only fallback (when FTS produces no word tokens and no vector)
  const pat = likeEscapePattern(rawSearch.trim());
  const params = kindFilter
    ? [pat, pat, pat, kindFilter, perSchemaLimit]
    : [pat, pat, pat, perSchemaLimit];
  const kindClause = kindFilter ? `itemKind = ?4 AND ` : "";
  const limitParam = kindFilter ? `?5` : `?4`;
  return runner.query<RawSearchHit>(
    `SELECT id, itemKind, itemId, title, meta, rank,
            1.0 AS bm25,
            1 AS ftsRank,
            NULL AS vecRank,
            NULL AS vecDist
     FROM ${schema}.searchDocument
     WHERE ${kindClause}(title LIKE ?1 ESCAPE '\\' OR meta LIKE ?2 ESCAPE '\\' OR body LIKE ?3 ESCAPE '\\')
     ORDER BY rank DESC, id ASC
     LIMIT ${limitParam}`,
    params,
  );
}

async function hydrateLexicalSnippets(
  runner: SqlRunner,
  candidates: readonly ScoredCandidate[],
  ftsQuery: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ftsQuery || candidates.length === 0) return out;
  const bySchema = new Map<DbSchema, string[]>();
  for (const c of candidates) {
    if (c.matchMode === "semantic") continue;
    const list = bySchema.get(c.schema) ?? [];
    list.push(c.id);
    bySchema.set(c.schema, list);
  }
  for (const [schema, ids] of bySchema.entries()) {
    const ph = inPlaceholders(ids.length);
    const rows = await runner.query<{ id: string; snippet: string | null }>(
      `SELECT id, fts_snippet(body, ?, '', '', '…', 26) AS snippet
       FROM ${schema}.searchDocument
       WHERE id IN (${ph})`,
      [ftsQuery, ...ids],
    );
    for (const r of rows) {
      if (r.snippet) out.set(r.id, r.snippet);
    }
  }
  return out;
}

/**
 * Merge and globally re-rank `main` + optional `priv` search candidates using Reciprocal Rank
 * Fusion (RRF) over global BM25 and cosine distance rankings, dropping superseded pastes and
 * distant vector-only noise.
 */
async function collectScoredCandidates(
  runner: SqlRunner,
  rawSearch: string,
  limit: number,
  vectorB64: string | undefined,
  includePriv: boolean,
  kindFilter?: SearchItemKind,
): Promise<ScoredCandidate[]> {
  const trimmed = rawSearch.trim();
  if (!trimmed) return [];

  const ftsQuery = buildFtsQuery(trimmed);
  const vecBlob = vectorB64 ? base64ToVector(vectorB64) : null;

  const ftsK = Math.min(Math.max(limit + 8, 16), 64);
  const vecK = Math.min(Math.max(limit + 4, 14), 48);
  const perSchemaLimit = Math.min(Math.max(limit + 8, 20), 64);
  const schemas = schemasFor(runner, includePriv);

  const byKey = new Map<string, RawSearchHit & { schema: DbSchema }>();
  for (const s of schemas) {
    const rows = await querySchemaCandidates(
      runner,
      s,
      trimmed,
      ftsQuery,
      vecBlob,
      ftsK,
      vecK,
      perSchemaLimit,
      kindFilter,
    );
    for (const r of rows) {
      if (!byKey.has(r.id)) byKey.set(r.id, { ...r, schema: s });
    }
  }
  if (byKey.size === 0) return [];

  // Filter out superseded pastes using targeted PK/index lookup only when pastes are present.
  const pasteIds = [...byKey.values()]
    .filter((r) => r.itemKind === "paste")
    .map((r) => r.itemId);
  const superseded = await findSupersededPasteIds(runner, pasteIds, includePriv);

  const filtered: Array<RawSearchHit & { schema: DbSchema }> = [];
  for (const r of byKey.values()) {
    if (r.itemKind === "paste" && superseded.has(r.itemId)) continue;
    const hasLexical = r.ftsRank !== null && r.ftsRank !== undefined;
    const dist = r.vecDist !== null && r.vecDist !== undefined ? Number(r.vecDist) : null;
    const hasStrongSemantic = dist !== null && Number.isFinite(dist) && dist <= MAX_SEMANTIC_ONLY_DISTANCE;
    if (!hasLexical && !hasStrongSemantic) continue;
    filtered.push(r);
  }
  if (filtered.length === 0) return [];

  // Compute global cross-schema FTS rank (by bm25 DESC) and Vector rank (by vecDist ASC)
  const lexicalSorted = filtered
    .filter((r) => r.ftsRank !== null && r.ftsRank !== undefined)
    .sort((a, b) => Number(b.bm25 ?? 0) - Number(a.bm25 ?? 0) || Number(b.rank) - Number(a.rank));
  const globalFtsRank = new Map<string, number>();
  for (let i = 0; i < lexicalSorted.length; i++) {
    globalFtsRank.set(lexicalSorted[i].id, i + 1);
  }

  const semanticSorted = filtered
    .filter((r) => r.vecDist !== null && r.vecDist !== undefined && Number(r.vecDist) <= MAX_SEMANTIC_ONLY_DISTANCE)
    .sort((a, b) => Number(a.vecDist ?? 2) - Number(b.vecDist ?? 2) || Number(b.rank) - Number(a.rank));
  const globalVecRank = new Map<string, number>();
  for (let i = 0; i < semanticSorted.length; i++) {
    globalVecRank.set(semanticSorted[i].id, i + 1);
  }

  const lowerPhrase = trimmed.toLowerCase();

  const scored: ScoredCandidate[] = filtered.map((r) => {
    const fRank = globalFtsRank.get(r.id) ?? null;
    const vRank = globalVecRank.get(r.id) ?? null;
    const bm25 = fRank !== null ? Number(r.bm25 ?? 0) : null;
    const vecDist = r.vecDist !== null && r.vecDist !== undefined ? Number(r.vecDist) : null;
    const matchMode: SearchMatchMode =
      fRank !== null && vRank !== null ? "hybrid" : fRank !== null ? "lexical" : "semantic";

    // Reciprocal Rank Fusion + gentle exact-title boost so exact title matches always stay on top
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
      id: r.id,
      schema: r.schema,
      itemKind: r.itemKind,
      itemId: r.itemId,
      title: r.title,
      meta: r.meta,
      rank: Number(r.rank ?? 0),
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
        b.rank - a.rank ||
        a.itemId.localeCompare(b.itemId),
    )
    .slice(0, limit + 1);

  const snippets = await hydrateLexicalSnippets(runner, winners, ftsQuery);
  for (const w of winners) {
    w.snippet = snippets.get(w.id) ?? "";
  }
  return winners;
}

/** Unified hybrid search across posts, thoughts, and pastes (single SQL pass per schema). */
export const hybridSearchQuery = defineSqlQuery({
  name: "hybridSearch",
  tables: ["searchDocument", "post", "thought", "paste"],
  empty: [] as HybridSearchRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, runner.admin);
    if (candidates.length === 0) return [];

    const postIds = candidates.filter((c) => c.itemKind === "post").map((c) => c.itemId);
    const thoughtIds = candidates.filter((c) => c.itemKind === "thought").map((c) => c.itemId);
    const pasteIds = candidates.filter((c) => c.itemKind === "paste").map((c) => c.itemId);

    const [postMeta, thoughtMeta, pasteMeta] = await Promise.all([
      queryMapByIds<PostDisplayMeta>(
        runner,
        "post",
        "id, title, date, publishedAt, description, tags, concern, color",
        postIds,
        false,
      ),
      queryMapByIds<ThoughtDisplayMeta>(
        runner,
        "thought",
        "id, body, createdAt, updatedAt, color",
        thoughtIds,
      ),
      queryMapByIds<PasteDisplayMeta>(
        runner,
        "paste",
        "id, title, excerpt, language, createdAt, sharedAt",
        pasteIds,
      ),
    ]);

    const out: HybridSearchRow[] = [];
    for (const c of candidates) {
      if (c.itemKind === "post") {
        const p = postMeta.get(c.itemId);
        if (!p) continue;
        out.push({
          kind: "post",
          id: p.id,
          title: p.title,
          subtitle: p.description || c.meta,
          body: c.snippet || p.description || c.meta,
          snippet: c.snippet,
          date: p.date,
          timestamp: Number(p.publishedAt),
          color: p.color,
          language: null,
          score: c.score,
          bm25: c.bm25,
          vecDist: c.vecDist,
          matchMode: c.matchMode,
        });
      } else if (c.itemKind === "thought") {
        const t = thoughtMeta.get(c.itemId);
        if (!t) continue;
        out.push({
          kind: "thought",
          id: t.id,
          title: "",
          subtitle: "",
          body: t.body,
          snippet: c.snippet,
          date: null,
          timestamp: Number(t.createdAt),
          color: t.color,
          language: null,
          score: c.score,
          bm25: c.bm25,
          vecDist: c.vecDist,
          matchMode: c.matchMode,
        });
      } else {
        const p = pasteMeta.get(c.itemId);
        if (!p) continue;
        out.push({
          kind: "paste",
          id: p.id,
          title: p.title ?? "",
          subtitle: p.excerpt,
          body: c.snippet || p.excerpt,
          snippet: c.snippet,
          date: null,
          timestamp: Number(p.sharedAt ?? p.createdAt),
          color: null,
          language: p.language,
          score: c.score,
          bm25: c.bm25,
          vecDist: c.vecDist,
          matchMode: c.matchMode,
        });
      }
    }
    return out;
  },
});

export const searchPostsQuery = defineSqlQuery({
  name: "searchPosts",
  tables: ["searchDocument", "post"],
  empty: [] as SearchPostRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, false, "post");
    if (candidates.length === 0) return [];
    const metaById = await queryMapByIds<PostDisplayMeta>(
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
        body: c.snippet || m.description || c.meta,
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
  tables: ["searchDocument", "thought"],
  empty: [] as SearchThoughtRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, runner.admin, "thought");
    if (candidates.length === 0) return [];
    const metaById = await queryMapByIds<ThoughtDisplayMeta>(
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
  tables: ["searchDocument", "paste"],
  empty: [] as SearchPasteRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit, vectorB64 }) => {
    const candidates = await collectScoredCandidates(runner, search, limit, vectorB64, runner.admin, "paste");
    if (candidates.length === 0) return [];
    const metaById = await queryMapByIds<PasteDisplayMeta>(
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
        body: c.snippet || m.excerpt,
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
