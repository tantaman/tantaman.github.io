// Shared SQL query helpers for dual-DB (`main` + optional `priv`) indexed window merges,
// batched foreign-key hydration, and `searchToken` B+Tree prefix search.

import type { SqlRunner, SqlValue } from "./types.ts";
import { prefixUpperBound, type SearchItemKind } from "../../shared/search-tokens.ts";

export type DbSchema = "main" | "priv";

const IN_BATCH_SIZE = 200;

export function inPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export function schemasFor(runner: SqlRunner, includePriv = runner.admin): readonly DbSchema[] {
  return includePriv ? (["main", "priv"] as const) : (["main"] as const);
}

export function uniqueStrings(values: Iterable<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/**
 * Execute an indexed query against `main` and (when `includePriv` is true) `priv`,
 * deduplicate by `id`, sort with `compare`, and optionally slice to `limit`.
 *
 * Running separate schema-local queries lets `sqlite-mvcc` use single-table B+Tree
 * direct pushdown on BOTH `main` and `priv` (fetching ~4-8 pages each instead of scanning).
 */
export async function queryMergedWindow<T extends { id: string }>(
  runner: SqlRunner,
  makeSql: (schema: DbSchema) => string,
  params: readonly SqlValue[],
  compare: (a: T, b: T) => number,
  limit?: number,
  includePriv = runner.admin,
): Promise<T[]> {
  const mainRows = await runner.query<T>(makeSql("main"), params);
  if (!includePriv) {
    return limit !== undefined ? mainRows.slice(0, limit) : mainRows;
  }
  const privRows = await runner.query<T>(makeSql("priv"), params);
  if (privRows.length === 0) {
    return limit !== undefined ? mainRows.slice(0, limit) : mainRows;
  }
  if (mainRows.length === 0) {
    return limit !== undefined ? privRows.slice(0, limit) : privRows;
  }
  const byId = new Map<string, T>();
  for (const r of mainRows) byId.set(r.id, r);
  for (const r of privRows) byId.set(r.id, r);
  const merged = [...byId.values()].sort(compare);
  return limit !== undefined ? merged.slice(0, limit) : merged;
}

/**
 * Look up a single row by primary key (or arbitrary single-row query) checking `main` first,
 * then `priv` when `includePriv` is true.
 */
export async function queryOneAcrossSchemas<T extends object>(
  runner: SqlRunner,
  makeSql: (schema: DbSchema) => string,
  params: readonly SqlValue[],
  includePriv = runner.admin,
): Promise<{ schema: DbSchema; row: T } | null> {
  const pub = await runner.queryOne<T>(makeSql("main"), params);
  if (pub) return { schema: "main", row: pub };
  if (!includePriv) return null;
  const priv = await runner.queryOne<T>(makeSql("priv"), params);
  if (priv) return { schema: "priv", row: priv };
  return null;
}

/**
 * Batch-load rows by `id IN (...)` across `main` (and `priv` when `includePriv` is true).
 */
export async function queryMapByIds<T extends { id: string }>(
  runner: SqlRunner,
  table: string,
  columnsSql: string,
  rawIds: Iterable<string | null | undefined>,
  includePriv = runner.admin,
  extraWhereSql?: string,
): Promise<Map<string, T>> {
  const ids = uniqueStrings(rawIds);
  const out = new Map<string, T>();
  if (ids.length === 0) return out;
  const schemas = schemasFor(runner, includePriv);
  const extra = extraWhereSql ? ` AND (${extraWhereSql})` : "";

  for (let i = 0; i < ids.length; i += IN_BATCH_SIZE) {
    const chunk = ids.slice(i, i + IN_BATCH_SIZE);
    const ph = inPlaceholders(chunk.length);
    for (const schema of schemas) {
      const rows = await runner.query<T>(
        `SELECT ${columnsSql} FROM ${schema}."${table}" WHERE id IN (${ph})${extra}`,
        chunk,
      );
      for (const r of rows) out.set(r.id, r);
    }
  }
  return out;
}

/**
 * Batch-load child rows grouped by a foreign key column across `main` (and `priv` when `includePriv`).
 */
export async function queryGroupedByFk<T extends { id?: string }>(
  runner: SqlRunner,
  table: string,
  fkCol: string,
  columnsSql: string,
  rawFkIds: Iterable<string | null | undefined>,
  opts: {
    includePriv?: boolean;
    extraWhereSql?: string;
    orderBySql?: string;
    compare?: (a: T, b: T) => number;
    perParentLimit?: number;
  } = {},
): Promise<Map<string, T[]>> {
  const fkIds = uniqueStrings(rawFkIds);
  const out = new Map<string, T[]>();
  if (fkIds.length === 0) return out;
  const includePriv = opts.includePriv ?? runner.admin;
  const schemas = schemasFor(runner, includePriv);
  const extra = opts.extraWhereSql ? ` AND (${opts.extraWhereSql})` : "";
  const order = opts.orderBySql ? ` ORDER BY ${opts.orderBySql}` : "";

  const seenIds = new Map<string, Set<string>>();

  for (let i = 0; i < fkIds.length; i += IN_BATCH_SIZE) {
    const chunk = fkIds.slice(i, i + IN_BATCH_SIZE);
    const ph = inPlaceholders(chunk.length);
    for (const schema of schemas) {
      const rows = await runner.query<T>(
        `SELECT ${columnsSql} FROM ${schema}."${table}" WHERE "${fkCol}" IN (${ph})${extra}${order}`,
        chunk,
      );
      for (const r of rows) {
        const key = String((r as Record<string, unknown>)[fkCol]);
        let list = out.get(key);
        if (!list) {
          list = [];
          out.set(key, list);
        }
        if (typeof r.id === "string") {
          let seen = seenIds.get(key);
          if (!seen) {
            seen = new Set<string>();
            seenIds.set(key, seen);
          }
          if (seen.has(r.id)) continue;
          seen.add(r.id);
        }
        list.push(r);
      }
    }
  }

  if (opts.compare || opts.perParentLimit !== undefined) {
    for (const [k, list] of out) {
      if (opts.compare) list.sort(opts.compare);
      if (opts.perParentLimit !== undefined && list.length > opts.perParentLimit) {
        out.set(k, list.slice(0, opts.perParentLimit));
      }
    }
  }
  return out;
}

/**
 * Batch-count child rows per foreign key value across `main` (and `priv` when `includePriv`).
 */
export async function countGroupedByFk(
  runner: SqlRunner,
  table: string,
  fkCol: string,
  rawFkIds: Iterable<string | null | undefined>,
  opts: {
    includePriv?: boolean;
    extraWhereSql?: string;
  } = {},
): Promise<Map<string, number>> {
  const fkIds = uniqueStrings(rawFkIds);
  const out = new Map<string, number>();
  if (fkIds.length === 0) return out;
  const includePriv = opts.includePriv ?? runner.admin;
  const schemas = schemasFor(runner, includePriv);
  const extra = opts.extraWhereSql ? ` AND (${opts.extraWhereSql})` : "";

  for (let i = 0; i < fkIds.length; i += IN_BATCH_SIZE) {
    const chunk = fkIds.slice(i, i + IN_BATCH_SIZE);
    const ph = inPlaceholders(chunk.length);
    for (const schema of schemas) {
      const rows = await runner.query<{ fk: string; cnt: number }>(
        `SELECT "${fkCol}" AS fk, COUNT(*) AS cnt
         FROM ${schema}."${table}"
         WHERE "${fkCol}" IN (${ph})${extra}
         GROUP BY "${fkCol}"`,
        chunk,
      );
      for (const r of rows) {
        out.set(r.fk, (out.get(r.fk) ?? 0) + Number(r.cnt));
      }
    }
  }
  return out;
}

/** Compare helper: DESC on numeric field, ASC tiebreak on string `id`. */
export function cmpDescId<T extends { id: string }>(getNum: (row: T) => number): (a: T, b: T) => number {
  return (a, b) => {
    const diff = getNum(b) - getNum(a);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

/** Compare helper: ASC on numeric field, ASC tiebreak on string `id`. */
export function cmpAscId<T extends { id: string }>(getNum: (row: T) => number): (a: T, b: T) => number {
  return (a, b) => {
    const diff = getNum(a) - getNum(b);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

/**
 * Extract searchable lowercase word prefixes from user search needles for B+Tree `searchToken` lookup.
 * Returns `null` when any needle cannot be narrowed by word tokens (e.g. single char or punctuation-only).
 */
export function searchPrefixesForNeedles(needles: readonly string[]): string[] | null {
  const prefixes: string[] = [];
  const seen = new Set<string>();
  for (const needle of needles) {
    const matches = needle.toLowerCase().match(/[a-z0-9]{2,}/g);
    if (!matches || matches.length === 0) return null;
    for (const m of matches) {
      if (m.length > 32) continue;
      if (/^\d+$/.test(m)) continue;
      if (!seen.has(m)) {
        seen.add(m);
        prefixes.push(m);
      }
    }
  }
  return prefixes.length > 0 ? prefixes : null;
}

/**
 * Use the B+Tree index `search_token_lookup(itemKind, token, rank DESC, itemId ASC)` to find
 * candidate `itemId`s matching every prefix token, ordered by descending rank.
 */
export async function findSearchTokenCandidates(
  runner: SqlRunner,
  itemKind: SearchItemKind,
  prefixes: readonly string[],
  includePriv: boolean,
  perTokenCap = 600,
): Promise<string[]> {
  const schemas = schemasFor(runner, includePriv);
  let candidateRank: Map<string, number> | null = null;

  for (const prefix of prefixes) {
    const upper = prefixUpperBound(prefix);
    const hits = new Map<string, number>();
    for (const schema of schemas) {
      const rows = await runner.query<{ itemId: string; rank: number }>(
        `SELECT itemId, rank
         FROM ${schema}.searchToken
         WHERE itemKind = ? AND token >= ? AND token < ?
         LIMIT ?`,
        [itemKind, prefix, upper, perTokenCap],
      );
      for (const r of rows) {
        const prev = hits.get(r.itemId);
        const rank = Number(r.rank);
        if (prev === undefined || rank > prev) hits.set(r.itemId, rank);
      }
    }
    if (hits.size === 0) return [];
    if (candidateRank === null) {
      candidateRank = hits;
    } else {
      const next = new Map<string, number>();
      for (const [id, rank] of candidateRank) {
        if (hits.has(id)) next.set(id, Math.max(rank, hits.get(id)!));
      }
      candidateRank = next;
      if (candidateRank.size === 0) return [];
    }
  }

  if (!candidateRank) return [];
  return [...candidateRank.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id]) => id);
}

export function matchesAllNeedles(needles: readonly string[], ...fields: Array<string | null | undefined>): boolean {
  const haystack = fields.filter((f): f is string => typeof f === "string" && f.length > 0).join("\n").toLowerCase();
  for (const n of needles) {
    if (!haystack.includes(n.toLowerCase())) return false;
  }
  return true;
}

export function likeEscapePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}
