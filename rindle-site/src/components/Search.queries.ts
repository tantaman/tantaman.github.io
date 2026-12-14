// Unified search candidates backed by the `searchToken` B+Tree inverted index.
// Prefix scans narrow candidates in O(log N) pages without downloading full post/paste bodies,
// then verify exact case-insensitive substring match against every query term.

import { z } from "zod";

import {
  cmpDescId,
  findSearchTokenCandidates,
  inPlaceholders,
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
      const ph = inPlaceholders(topIds.length);
      const rows = await runner.query<SearchPostRow>(
        `SELECT p.id, p.title, p.date, p.publishedAt, p.description, COALESCE(b.body, '') AS body,
                p.tags, p.concern, p.color
         FROM main.post p
         LEFT JOIN main.postBody b ON b.id = p.id
         WHERE p.id IN (${ph})
         ORDER BY p.publishedAt DESC, p.id ASC`,
        topIds,
      );
      return rows
        .filter((r) => matchesAllNeedles(needles, r.title, r.description, r.body, r.tags, r.concern))
        .slice(0, limit + 1);
    }

    // Fallback for single-character / punctuation-only queries
    const first = likeEscapePattern(needles[0]);
    const rows = await runner.query<SearchPostRow>(
      `SELECT p.id, p.title, p.date, p.publishedAt, p.description, COALESCE(b.body, '') AS body,
              p.tags, p.concern, p.color
       FROM main.post p
       LEFT JOIN main.postBody b ON b.id = p.id
       WHERE p.title LIKE ? ESCAPE '\\'
          OR p.description LIKE ? ESCAPE '\\'
          OR p.tags LIKE ? ESCAPE '\\'
          OR p.concern LIKE ? ESCAPE '\\'
          OR b.body LIKE ? ESCAPE '\\'
       ORDER BY p.publishedAt DESC, p.id ASC
       LIMIT ?`,
      [first, first, first, first, first, limit * 3 + 20],
    );
    return rows
      .filter((r) => matchesAllNeedles(needles, r.title, r.description, r.body, r.tags, r.concern))
      .slice(0, limit + 1);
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

      const byId = new Map<string, SearchPasteRow>();
      const ph = inPlaceholders(leafIds.length);
      for (const s of schemasFor(runner)) {
        const rows = await runner.query<SearchPasteRow>(
          `SELECT p.id, p.title, COALESCE(b.body, '') AS body, p.excerpt, p.language, p.createdAt, p.sharedAt
           FROM ${s}.paste p
           LEFT JOIN ${s}.pasteBody b ON b.id = p.id
           WHERE p.id IN (${ph})`,
          leafIds,
        );
        for (const r of rows) byId.set(r.id, r);
      }

      return [...byId.values()]
        .filter((r) => matchesAllNeedles(needles, r.title, r.body, r.excerpt, r.language))
        .sort(sortFn)
        .slice(0, limit + 1);
    }

    const first = likeEscapePattern(needles[0]);
    const rows = await queryMergedWindow<SearchPasteRow>(
      runner,
      (s) =>
        `SELECT p.id, p.title, COALESCE(b.body, '') AS body, p.excerpt, p.language, p.createdAt, p.sharedAt
         FROM ${s}.paste p
         LEFT JOIN ${s}.pasteBody b ON b.id = p.id
         WHERE p.excerpt LIKE ? ESCAPE '\\'
            OR p.language LIKE ? ESCAPE '\\'
            OR p.title LIKE ? ESCAPE '\\'
            OR b.body LIKE ? ESCAPE '\\'
         ORDER BY ${runner.admin ? "p.createdAt" : "p.sharedAt"} DESC, p.id ASC
         LIMIT ?`,
      [first, first, first, first, limit * 3 + 30],
      sortFn,
    );

    return rows
      .filter((r) => !superseded.has(r.id) && matchesAllNeedles(needles, r.title, r.body, r.excerpt, r.language))
      .slice(0, limit + 1);
  },
});
