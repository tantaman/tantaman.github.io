// Named, React-free paste views shared by the browser Web Worker, SSR loaders, and unlisted-paste
// capability endpoints.
//
// Shared pastes (`shared = 1`) live in `main`; unlisted pastes (`shared = 0`) live in `priv` so
// anonymous browsers cannot enumerate them from public R2 segments. Exact-ID detail/diff/comment
// reads work for anyone holding the URL:
//   - Admins read `main` + attached `priv` directly in SQL.
//   - SSR reads `main` + `priv` directly via `runner.capabilityRead`.
//   - Anonymous browser navigations to an unlisted paste fall back to `/api/paste/:id*`.

import { z } from "zod";

import type { PasteAttachment } from "../../shared/db-types.ts";
import {
  cmpAscId,
  cmpDescId,
  countGroupedByFk,
  queryGroupedByFk,
  queryMapByIds,
  queryMergedWindow,
  queryOneAcrossSchemas,
  schemasFor,
} from "../db/sql-helpers.ts";
import { defineSqlQuery, type SqlRunner } from "../db/types.ts";

export interface PasteListRow {
  id: string;
  title: string | null;
  excerpt: string;
  language: string;
  createdAt: number;
  parentId: string | null;
  shared: number;
  sharedAt: number | null;
}

export type PasteListRef = PasteListRow;

export interface PasteRelationSummary {
  id: string;
  title: string | null;
  createdAt: number;
  parentId: string | null;
}

export interface PasteDetailRow {
  id: string;
  body: string;
  language: string;
  title: string | null;
  excerpt: string;
  createdAt: number;
  parentId: string | null;
  shared: number;
  sharedAt: number | null;
  contentRevision: string | null;
  updatedAt: number | null;
  attachments: PasteAttachment[];
  parent: PasteRelationSummary[];
  children: PasteRelationSummary[];
}

export interface PasteDiffItem {
  id: string;
  body: string;
  language: string;
  title: string | null;
  excerpt: string;
  createdAt: number;
  parentId: string | null;
  shared: number;
  sharedAt: number | null;
}

export interface PasteDiffRow extends PasteDiffItem {
  parent: PasteDiffItem[];
}

export interface PasteCommentRow {
  id: string;
  pasteId: string;
  authorId: string;
  authorName: string;
  parentId: string | null;
  body: string;
  createdAt: number;
  deletedAt: number | null;
  anchorQuote: string | null;
  anchorPrefix: string | null;
  anchorSuffix: string | null;
  anchorStart: number | null;
  replyCount: number;
}

export interface PasteFileReferenceRow {
  pasteId: string;
  fileName: string;
  document: Array<{ id: string; title: string | null }>;
}

export interface PasteFileRow {
  id: string;
  fileName: string;
  mediaType: string;
  size: number;
  createdAt: number;
  references: PasteFileReferenceRow[];
}

export interface PasteHistoryRow {
  id: string;
  pasteId: string;
  title: string | null;
  language: string;
  savedAt: number;
}

export interface PasteRevisionRow extends PasteHistoryRow {
  body: string;
}

export const PASTES_PAGE_SIZE = 40;
export const PASTES_MAX_LIMIT = 1_000;
export const PASTES_RECENT_LIMIT = 5;
export const PASTE_FORKS_LIMIT = 500;
export const PASTE_COMMENTS_PAGE_SIZE = 100;
export const PASTE_COMMENTS_MAX_LIMIT = 2_000;

const pageArgs = z.object({
  limit: z.number().int().min(1).max(PASTES_MAX_LIMIT),
});
const pasteIdArgs = z.string().min(1).max(500);
const pasteCommentsArgs = z.object({
  pasteId: pasteIdArgs,
  limit: z.number().int().min(PASTE_COMMENTS_PAGE_SIZE).max(PASTE_COMMENTS_MAX_LIMIT),
});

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

/** Newest leaf window: shared pastes ordered by `sharedAt` for readers, all pastes ordered by `createdAt` for admins. */
export const pastesQuery = defineSqlQuery({
  name: "pastes",
  tables: ["paste"],
  empty: [] as PasteListRow[],
  parseArgs: (raw) => pageArgs.parse(raw),
  run: async (runner, { limit }) => {
    const superseded = await loadSupersededPasteIds(runner, runner.admin);
    const fetchLimit = limit + 1 + superseded.size;

    if (runner.admin) {
      const rows = await queryMergedWindow<PasteListRow>(
        runner,
        (s) =>
          `SELECT id, title, excerpt, language, createdAt, parentId, shared, sharedAt
           FROM ${s}.paste
           ORDER BY createdAt DESC, id ASC
           LIMIT ?`,
        [fetchLimit],
        cmpDescId((r) => r.createdAt),
      );
      return rows.filter((r) => !superseded.has(r.id)).slice(0, limit + 1);
    }

    const rows = await runner.query<PasteListRow>(
      `SELECT id, title, excerpt, language, createdAt, parentId, shared, sharedAt
       FROM main.paste
       WHERE shared = 1
       ORDER BY sharedAt DESC, id ASC
       LIMIT ?`,
      [fetchLimit],
    );
    return rows.filter((r) => !superseded.has(r.id)).slice(0, limit + 1);
  },
});

async function fetchCapabilityJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Paste capability read failed (${res.status})`);
  return (await res.json()) as T;
}

type RawPasteWithBody = Omit<PasteDetailRow, "attachments" | "parent" | "children">;

/** One paste plus its body, attachments, parent summary, and direct forks. */
export const pasteQuery = defineSqlQuery({
  name: "paste",
  tables: ["paste", "pasteBody", "pasteAttachment"],
  empty: null as PasteDetailRow | null,
  parseArgs: (raw) => pasteIdArgs.parse(raw),
  run: async (runner, id) => {
    const canReadPriv = runner.admin || runner.capabilityRead === true;
    const found = await queryOneAcrossSchemas<RawPasteWithBody>(
      runner,
      (s) =>
        `SELECT p.id, COALESCE(b.body, '') AS body, p.language, p.title, p.excerpt, p.createdAt,
                p.parentId, p.shared, p.sharedAt, p.contentRevision, p.updatedAt
         FROM ${s}.paste p
         LEFT JOIN ${s}.pasteBody b ON b.id = p.id
         WHERE p.id = ?
         LIMIT 1`,
      [id],
      canReadPriv,
    );

    if (!found) {
      if (runner.isBrowser && !canReadPriv) {
        return fetchCapabilityJson<PasteDetailRow>(`/api/paste/${encodeURIComponent(id)}`);
      }
      return null;
    }

    const row = found.row;
    const [attachments, parentFound, children] = await Promise.all([
      runner.query<PasteAttachment>(
        `SELECT id, pasteId, storageKey, fileName, mediaType, size, createdAt, position
         FROM ${found.schema}.pasteAttachment
         WHERE pasteId = ?
         ORDER BY position ASC, id ASC
         LIMIT 100`,
        [id],
      ),
      row.parentId
        ? queryOneAcrossSchemas<PasteRelationSummary>(
            runner,
            (s) => `SELECT id, title, createdAt, parentId FROM ${s}.paste WHERE id = ? LIMIT 1`,
            [row.parentId],
            canReadPriv,
          )
        : Promise.resolve(null),
      queryMergedWindow<PasteRelationSummary>(
        runner,
        (s) =>
          `SELECT id, title, createdAt, parentId
           FROM ${s}.paste
           WHERE parentId = ?
           ORDER BY createdAt ASC, id ASC
           LIMIT ?`,
        [id, PASTE_FORKS_LIMIT],
        cmpAscId((r) => r.createdAt),
        PASTE_FORKS_LIMIT,
        canReadPriv,
      ),
    ]);

    return {
      ...row,
      attachments,
      parent: parentFound ? [parentFound.row] : [],
      children,
    };
  },
});

/** Diff view: paste + parent with both full bodies. */
export const pasteDiffQuery = defineSqlQuery({
  name: "pasteDiff",
  tables: ["paste", "pasteBody"],
  empty: null as PasteDiffRow | null,
  parseArgs: (raw) => pasteIdArgs.parse(raw),
  run: async (runner, id) => {
    const canReadPriv = runner.admin || runner.capabilityRead === true;
    const found = await queryOneAcrossSchemas<PasteDiffItem>(
      runner,
      (s) =>
        `SELECT p.id, COALESCE(b.body, '') AS body, p.language, p.title, p.excerpt,
                p.createdAt, p.parentId, p.shared, p.sharedAt
         FROM ${s}.paste p
         LEFT JOIN ${s}.pasteBody b ON b.id = p.id
         WHERE p.id = ?
         LIMIT 1`,
      [id],
      canReadPriv,
    );

    if (!found) {
      if (runner.isBrowser && !canReadPriv) {
        return fetchCapabilityJson<PasteDiffRow>(`/api/paste/${encodeURIComponent(id)}/diff`);
      }
      return null;
    }

    const parentFound = found.row.parentId
      ? await queryOneAcrossSchemas<PasteDiffItem>(
          runner,
          (s) =>
            `SELECT p.id, COALESCE(b.body, '') AS body, p.language, p.title, p.excerpt,
                    p.createdAt, p.parentId, p.shared, p.sharedAt
             FROM ${s}.paste p
             LEFT JOIN ${s}.pasteBody b ON b.id = p.id
             WHERE p.id = ?
             LIMIT 1`,
          [found.row.parentId],
          canReadPriv,
        )
      : null;

    return {
      ...found.row,
      parent: parentFound ? [parentFound.row] : [],
    };
  },
});

type RawPasteComment = Omit<PasteCommentRow, "replyCount">;

export const pasteCommentsQuery = defineSqlQuery({
  name: "pasteComments",
  tables: ["pasteComment", "paste"],
  empty: [] as PasteCommentRow[],
  parseArgs: (raw) => pasteCommentsArgs.parse(raw),
  run: async (runner, { pasteId, limit }) => {
    const canReadPriv = runner.admin || runner.capabilityRead === true;
    if (!canReadPriv && runner.isBrowser) {
      const inPublic = await runner.queryOne<{ id: string }>(
        `SELECT id FROM main.paste WHERE id = ? LIMIT 1`,
        [pasteId],
      );
      if (!inPublic) {
        const remote = await fetchCapabilityJson<PasteCommentRow[]>(
          `/api/paste/${encodeURIComponent(pasteId)}/comments?limit=${encodeURIComponent(String(limit))}`,
        );
        return remote ?? [];
      }
    }

    const rows = await queryMergedWindow<RawPasteComment>(
      runner,
      (s) =>
        `SELECT id, pasteId, authorId, authorName, parentId, body, createdAt, deletedAt,
                anchorQuote, anchorPrefix, anchorSuffix, anchorStart
         FROM ${s}.pasteComment
         WHERE pasteId = ?
         ORDER BY createdAt ASC, id ASC
         LIMIT ?`,
      [pasteId, limit + 1],
      cmpAscId((r) => r.createdAt),
      limit + 1,
      canReadPriv,
    );
    if (rows.length === 0) return [];
    const counts = await countGroupedByFk(
      runner,
      "pasteComment",
      "parentId",
      rows.map((r) => r.id),
      { includePriv: canReadPriv },
    );
    return rows.map((r) => ({ ...r, replyCount: counts.get(r.id) ?? 0 }));
  },
});

interface RawPasteFile {
  id: string;
  fileName: string;
  mediaType: string;
  size: number;
  createdAt: number;
}

interface RawPasteAttachmentRef {
  id: string;
  pasteId: string;
  storageKey: string;
  fileName: string;
  createdAt: number;
}

/** One row per active storage object that has at least one visible paste reference. */
export const pasteFilesQuery = defineSqlQuery({
  name: "pasteFiles",
  tables: ["pasteFile", "pasteAttachment", "paste"],
  empty: [] as PasteFileRow[],
  parseArgs: (raw) => pageArgs.parse(raw),
  run: async (runner, { limit }) => {
    const files = await queryMergedWindow<RawPasteFile>(
      runner,
      (s) =>
        `SELECT id, fileName, mediaType, size, createdAt
         FROM ${s}.pasteFile
         WHERE state = 'active'
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [Math.min(limit * 3 + 50, 2_000)],
      cmpDescId((r) => r.createdAt),
    );
    if (files.length === 0) return [];

    const refsByStorage = await queryGroupedByFk<RawPasteAttachmentRef>(
      runner,
      "pasteAttachment",
      "storageKey",
      "id, pasteId, storageKey, fileName, createdAt",
      files.map((f) => f.id),
      {
        orderBySql: "createdAt DESC, pasteId DESC, id DESC",
        compare: (a, b) =>
          b.createdAt !== a.createdAt
            ? b.createdAt - a.createdAt
            : b.pasteId !== a.pasteId
              ? (b.pasteId < a.pasteId ? -1 : 1)
              : b.id < a.id
                ? -1
                : b.id > a.id
                  ? 1
                  : 0,
      },
    );

    const allPasteIds: string[] = [];
    for (const refs of refsByStorage.values()) {
      for (const ref of refs) allPasteIds.push(ref.pasteId);
    }
    const pastesById = await queryMapByIds<{ id: string; title: string | null }>(
      runner,
      "paste",
      "id, title",
      allPasteIds,
    );

    const out: PasteFileRow[] = [];
    for (const f of files) {
      const visibleRefs = (refsByStorage.get(f.id) ?? []).filter((ref) => pastesById.has(ref.pasteId));
      if (visibleRefs.length === 0) continue;
      const topRef = visibleRefs[0];
      const doc = pastesById.get(topRef.pasteId);
      out.push({
        ...f,
        references: [
          {
            pasteId: topRef.pasteId,
            fileName: topRef.fileName,
            document: doc ? [doc] : [],
          },
        ],
      });
      if (out.length >= limit + 1) break;
    }
    return out;
  },
});

export const pasteHistoryQuery = defineSqlQuery({
  name: "pasteHistory",
  tables: ["pasteRevision"],
  empty: [] as PasteHistoryRow[],
  parseArgs: (raw) => z.object({ pasteId: pasteIdArgs, limit: z.number().int().min(1).max(1_000) }).parse(raw),
  run: async (runner, { pasteId, limit }) => {
    if (!runner.admin || !pasteId) return [];
    return queryMergedWindow<PasteHistoryRow>(
      runner,
      (s) =>
        `SELECT id, pasteId, title, language, savedAt
         FROM ${s}.pasteRevision
         WHERE pasteId = ?
         ORDER BY savedAt DESC, id ASC
         LIMIT ?`,
      [pasteId, limit + 1],
      cmpDescId((r) => r.savedAt),
      limit + 1,
      true,
    );
  },
});

export const pasteRevisionQuery = defineSqlQuery({
  name: "pasteRevision",
  tables: ["pasteRevision"],
  empty: null as PasteRevisionRow | null,
  parseArgs: (raw) => z.object({ pasteId: pasteIdArgs, id: pasteIdArgs }).parse(raw),
  run: async (runner, { pasteId, id }) => {
    if (!runner.admin || !pasteId || !id) return null;
    const found = await queryOneAcrossSchemas<PasteRevisionRow>(
      runner,
      (s) =>
        `SELECT id, pasteId, title, language, body, savedAt
         FROM ${s}.pasteRevision
         WHERE pasteId = ? AND id = ?
         LIMIT 1`,
      [pasteId, id],
      true,
    );
    return found?.row ?? null;
  },
});
