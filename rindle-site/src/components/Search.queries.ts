// Unified search candidates backed by the `searchToken` B+Tree inverted index.
// Prefix scans narrow candidates in O(log N) pages without downloading full post/paste bodies,
// then verify exact case-insensitive substring match against every query term.

import { z } from "zod";

import {
  cmpDescId,
  findSearchTokenCandidates,
  likeEscapePattern,
  matchesAllNeedles,
  queryMapByIds,
  queryMergedWindow,
  schemasFor,
  searchPrefixesForNeedles,
} from "../db/sql-helpers.ts";
import { defineSqlQuery, type SqlRunner } from "../db/types.ts";

export const SEARCH_PAGE_SIZE = 24;
export const SEARCH_MAX_LIMIT = 96;
const SEARCH_MAX_TERMS = 8;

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
}

export interface SearchThoughtRow {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  color: string | null;
}

export interface SearchPasteRow {
  id: string;
  title: string | null;
  body: string;
  excerpt: string;
  language: string;
  createdAt: number;
  sharedAt: number | null;
}

const searchArgs = z.object({
  search: z.string().max(200),
  limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT),
});

function terms(search: string): string[] {
  return search.trim().split(/\s+/u).filter(Boolean).slice(0, SEARCH_MAX_TERMS);
}

async function loadSupersededPasteIds(runner: SqlRunner, includePriv: boolean): Promise<Set<string>> {
  const parents = new Set<string>();
  for (const s of schemasFor(runner, includePriv)) {
    const rows = await runner.query<{ parentId: string }>(
      `SELECT DISTINCT parentId FROM ${s}.paste WHERE parentId IS NOT NULL`,
    );
    for (const r of rows) parents.add(r.parentId);
  }
  return parents;
}

type SearchPostMeta = Omit<SearchPostRow, "body">;
type SearchPasteMeta = Omit<SearchPasteRow, "body">;

export const searchPostsQuery = defineSqlQuery({
  name: "searchPosts",
  tables: ["post", "postBody", "searchToken"],
  empty: [] as SearchPostRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit }) => {
    const needles = terms(search);
    if (needles.length === 0) return [];

    const prefixes = searchPrefixesForNeedles(needles);
    if (prefixes) {
      const candidateIds = await findSearchTokenCandidates(runner, "post", prefixes, false, 600);
      if (candidateIds.length === 0) return [];
      const topIds = candidateIds.slice(0, Math.max(limit * 4, 120));
      const metaById = await queryMapByIds<SearchPostMeta>(
        runner,
        "post",
        "id, title, date, publishedAt, description, tags, concern, color",
        topIds,
        false,
      );
      const foundIds = [...metaById.keys()];
      const bodyById = await queryMapByIds<{ id: string; body: string }>(
        runner,
        "postBody",
        "id, body",
        foundIds,
        false,
      );
      const rows: SearchPostRow[] = [];
      for (const meta of metaById.values()) {
        const row: SearchPostRow = { ...meta, body: bodyById.get(meta.id)?.body ?? "" };
        if (matchesAllNeedles(needles, row.title, row.description, row.body, row.tags, row.concern)) {
          rows.push(row);
        }
      }
      return rows.sort(cmpDescId((r) => r.publishedAt)).slice(0, limit + 1);
    }

    // Fallback for single-character / punctuation-only queries: match metadata first to avoid
    // scanning `postBody` unless metadata alone yields fewer than `limit + 1` hits.
    const first = likeEscapePattern(needles[0]);
    const metaRows = await runner.query<SearchPostMeta>(
      `SELECT id, title, date, publishedAt, description, tags, concern, color
       FROM main.post
       WHERE title LIKE ? ESCAPE '\\'
          OR description LIKE ? ESCAPE '\\'
          OR tags LIKE ? ESCAPE '\\'
          OR concern LIKE ? ESCAPE '\\'
       ORDER BY publishedAt DESC, id ASC
       LIMIT ?`,
      [first, first, first, first, limit * 3 + 20],
    );
    const bodyById = await queryMapByIds<{ id: string; body: string }>(
      runner,
      "postBody",
      "id, body",
      metaRows.map((r) => r.id),
      false,
    );
    const byId = new Map<string, SearchPostRow>();
    for (const meta of metaRows) {
      const row: SearchPostRow = { ...meta, body: bodyById.get(meta.id)?.body ?? "" };
      if (matchesAllNeedles(needles, row.title, row.description, row.body, row.tags, row.concern)) {
        byId.set(row.id, row);
      }
    }
    if (byId.size < limit + 1) {
      const bodyHits = await runner.query<{ id: string; body: string }>(
        `SELECT id, body FROM main.postBody WHERE body LIKE ? ESCAPE '\\' LIMIT ?`,
        [first, limit * 3 + 20],
      );
      const missingIds = bodyHits.map((b) => b.id).filter((id) => !byId.has(id));
      if (missingIds.length > 0) {
        const extraMeta = await queryMapByIds<SearchPostMeta>(
          runner,
          "post",
          "id, title, date, publishedAt, description, tags, concern, color",
          missingIds,
          false,
        );
        for (const b of bodyHits) {
          if (byId.has(b.id)) continue;
          const meta = extraMeta.get(b.id);
          if (!meta) continue;
          const row: SearchPostRow = { ...meta, body: b.body };
          if (matchesAllNeedles(needles, row.title, row.description, row.body, row.tags, row.concern)) {
            byId.set(row.id, row);
          }
        }
      }
    }
    return [...byId.values()].sort(cmpDescId((r) => r.publishedAt)).slice(0, limit + 1);
  },
});

export const searchThoughtsQuery = defineSqlQuery({
  name: "searchThoughts",
  tables: ["thought", "searchToken"],
  empty: [] as SearchThoughtRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit }) => {
    const needles = terms(search);
    if (needles.length === 0) return [];

    const prefixes = searchPrefixesForNeedles(needles);
    if (prefixes) {
      const candidateIds = await findSearchTokenCandidates(runner, "thought", prefixes, runner.admin, 600);
      if (candidateIds.length === 0) return [];
      const topIds = candidateIds.slice(0, Math.max(limit * 4, 150));
      const byId = await queryMapByIds<SearchThoughtRow>(
        runner,
        "thought",
        "id, body, createdAt, updatedAt, color",
        topIds,
      );
      return [...byId.values()]
        .filter((r) => matchesAllNeedles(needles, r.body))
        .sort(cmpDescId((r) => r.createdAt))
        .slice(0, limit + 1);
    }

    const first = likeEscapePattern(needles[0]);
    const rows = await queryMergedWindow<SearchThoughtRow>(
      runner,
      (s) =>
        `SELECT id, body, createdAt, updatedAt, color
         FROM ${s}.thought
         WHERE body LIKE ? ESCAPE '\\'
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [first, limit * 3 + 20],
      cmpDescId((r) => r.createdAt),
    );
    return rows.filter((r) => matchesAllNeedles(needles, r.body)).slice(0, limit + 1);
  },
});

export const searchPastesQuery = defineSqlQuery({
  name: "searchPastes",
  tables: ["paste", "pasteBody", "searchToken"],
  empty: [] as SearchPasteRow[],
  parseArgs: (raw) => searchArgs.parse(raw),
  run: async (runner, { search, limit }) => {
    const needles = terms(search);
    if (needles.length === 0) return [];

    const superseded = await loadSupersededPasteIds(runner, runner.admin);
    const sortFn = cmpDescId<SearchPasteRow>((r) => (runner.admin ? r.createdAt : (r.sharedAt ?? r.createdAt)));
    const prefixes = searchPrefixesForNeedles(needles);

    if (prefixes) {
      const candidateIds = await findSearchTokenCandidates(runner, "paste", prefixes, runner.admin, 600);
      const leafIds = candidateIds.filter((id) => !superseded.has(id)).slice(0, Math.max(limit * 4, 120));
      if (leafIds.length === 0) return [];

      const metaById = await queryMapByIds<SearchPasteMeta>(
        runner,
        "paste",
        "id, title, excerpt, language, createdAt, sharedAt",
        leafIds,
      );
      const bodyById = await queryMapByIds<{ id: string; body: string }>(
        runner,
        "pasteBody",
        "id, body",
        metaById.keys(),
      );

      const rows: SearchPasteRow[] = [];
      for (const meta of metaById.values()) {
        const row: SearchPasteRow = { ...meta, body: bodyById.get(meta.id)?.body ?? "" };
        if (matchesAllNeedles(needles, row.title, row.body, row.excerpt, row.language)) {
          rows.push(row);
        }
      }
      return rows.sort(sortFn).slice(0, limit + 1);
    }

    const first = likeEscapePattern(needles[0]);
    const metaRows = await queryMergedWindow<SearchPasteMeta>(
      runner,
      (s) =>
        `SELECT id, title, excerpt, language, createdAt, sharedAt
         FROM ${s}.paste
         WHERE excerpt LIKE ? ESCAPE '\\'
            OR language LIKE ? ESCAPE '\\'
            OR title LIKE ? ESCAPE '\\'
         ORDER BY ${runner.admin ? "createdAt" : "sharedAt"} DESC, id ASC
         LIMIT ?`,
      [first, first, first, limit * 3 + 30],
      cmpDescId<SearchPasteMeta>((r) => (runner.admin ? r.createdAt : (r.sharedAt ?? r.createdAt))),
    );
    const leafMeta = metaRows.filter((r) => !superseded.has(r.id));
    const bodyById = await queryMapByIds<{ id: string; body: string }>(
      runner,
      "pasteBody",
      "id, body",
      leafMeta.map((r) => r.id),
    );
    const byId = new Map<string, SearchPasteRow>();
    for (const meta of leafMeta) {
      const row: SearchPasteRow = { ...meta, body: bodyById.get(meta.id)?.body ?? "" };
      if (matchesAllNeedles(needles, row.title, row.body, row.excerpt, row.language)) {
        byId.set(row.id, row);
      }
    }
    if (byId.size < limit + 1) {
      const bodyHits: Array<{ id: string; body: string }> = [];
      for (const s of schemasFor(runner)) {
        const hits = await runner.query<{ id: string; body: string }>(
          `SELECT id, body FROM ${s}.pasteBody WHERE body LIKE ? ESCAPE '\\' LIMIT ?`,
          [first, limit * 3 + 30],
        );
        for (const h of hits) {
          if (!superseded.has(h.id) && !byId.has(h.id)) bodyHits.push(h);
        }
      }
      if (bodyHits.length > 0) {
        const extraMeta = await queryMapByIds<SearchPasteMeta>(
          runner,
          "paste",
          "id, title, excerpt, language, createdAt, sharedAt",
          bodyHits.map((b) => b.id),
        );
        for (const b of bodyHits) {
          if (byId.has(b.id)) continue;
          const meta = extraMeta.get(b.id);
          if (!meta) continue;
          const row: SearchPasteRow = { ...meta, body: b.body };
          if (matchesAllNeedles(needles, row.title, row.body, row.excerpt, row.language)) {
            byId.set(row.id, row);
          }
        }
      }
    }
    return [...byId.values()].sort(sortFn).slice(0, limit + 1);
  },
});
