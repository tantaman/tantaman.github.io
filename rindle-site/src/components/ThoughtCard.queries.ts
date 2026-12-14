// Named, React-free queries for the short-form thought substrate.
// Anonymous readers read solely from `main` (public DB); admins merge `main` + attached `priv`.

import { z } from "zod";

import type { ThoughtAttachment, ThoughtHistory } from "../../shared/db-types.ts";
import {
  cmpAscId,
  cmpDescId,
  countGroupedByFk,
  queryGroupedByFk,
  queryMapByIds,
  queryMergedWindow,
  queryOneAcrossSchemas,
} from "../db/sql-helpers.ts";
import { defineSqlQuery, type SqlRunner } from "../db/types.ts";

export interface ThoughtCardRow {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  version: number;
  parentId: string | null;
  color: string | null;
  private: number;
}

export type ThoughtCardRef = ThoughtCardRow;

export interface ThoughtTagLinkRow {
  id: string;
  thoughtId: string;
  tagId: string;
  position: number;
  tag: { id: string; name: string; normalizedName: string } | null;
}

export interface ThoughtFeedAttachmentRow {
  id: string;
  thoughtId: string;
  storageKey: string;
  mediaType: string;
  fileName: string;
  position: number;
}

export interface ThoughtFeedRow extends ThoughtCardRow {
  replyCount: number;
  attachments: ThoughtFeedAttachmentRow[];
  tagLinks: ThoughtTagLinkRow[];
  tasks: Array<{ id: string }>;
}

export type ThoughtReplyRow = ThoughtFeedRow;

export interface ThoughtDetailReplyRow extends ThoughtCardRow {
  replyCount: number;
  attachments: ThoughtAttachment[];
  tagLinks: ThoughtTagLinkRow[];
}

export interface ThoughtDetailRow extends ThoughtCardRow {
  replyCount: number;
  attachments: ThoughtAttachment[];
  tagLinks: ThoughtTagLinkRow[];
  history: ThoughtHistory[];
  tasks: Array<{ id: string; projectId: string | null }>;
  projects: Array<{ id: string; status: string }>;
  replies: ThoughtDetailReplyRow[];
}

export const THOUGHTS_PAGE_SIZE = 40;
export const THOUGHTS_MAX_LIMIT = 1_000;
export const THOUGHT_REPLIES_LIMIT = 500;
export const THOUGHT_FEED_REPLIES_PAGE_SIZE = 500;
export const THOUGHT_FEED_REPLIES_MAX_LIMIT = 5_000;

const THOUGHT_COLS = "id, body, createdAt, updatedAt, version, parentId, color, private";

const pageArgs = z.object({
  limit: z.number().int().min(THOUGHTS_PAGE_SIZE).max(THOUGHTS_MAX_LIMIT),
});

const replyPageArgs = z.object({
  limit: z.number().int().min(THOUGHT_FEED_REPLIES_PAGE_SIZE).max(THOUGHT_FEED_REPLIES_MAX_LIMIT),
});

const thoughtIdArgs = z.string().min(1).max(500);

interface RawTagLink {
  id: string;
  thoughtId: string;
  tagId: string;
  position: number;
}

interface TagProfile {
  id: string;
  name: string;
  normalizedName: string;
}

async function hydrateTagLinks(
  runner: SqlRunner,
  thoughtIds: readonly string[],
): Promise<Map<string, ThoughtTagLinkRow[]>> {
  const rawLinks = await queryGroupedByFk<RawTagLink>(
    runner,
    "thoughtTag",
    "thoughtId",
    "id, thoughtId, tagId, position",
    thoughtIds,
    {
      orderBySql: "position ASC, id ASC",
      compare: (a, b) => (a.position !== b.position ? a.position - b.position : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      perParentLimit: 200,
    },
  );
  const allTagIds: string[] = [];
  for (const links of rawLinks.values()) {
    for (const l of links) allTagIds.push(l.tagId);
  }
  const tagsById = await queryMapByIds<TagProfile>(runner, "tag", "id, name, normalizedName", allTagIds);

  const out = new Map<string, ThoughtTagLinkRow[]>();
  for (const [thoughtId, links] of rawLinks) {
    out.set(
      thoughtId,
      links.map((l) => ({ ...l, tag: tagsById.get(l.tagId) ?? null })),
    );
  }
  return out;
}

async function hydrateThoughtFeedRows(
  runner: SqlRunner,
  rows: readonly ThoughtCardRow[],
): Promise<ThoughtFeedRow[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [replyCounts, attachments, tagLinks, tasks] = await Promise.all([
    countGroupedByFk(runner, "thought", "parentId", ids),
    queryGroupedByFk<ThoughtFeedAttachmentRow>(
      runner,
      "thoughtAttachment",
      "thoughtId",
      "id, thoughtId, storageKey, mediaType, fileName, position",
      ids,
      {
        orderBySql: "position ASC, id ASC",
        compare: (a, b) => (a.position !== b.position ? a.position - b.position : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        perParentLimit: 100,
      },
    ),
    hydrateTagLinks(runner, ids),
    queryGroupedByFk<{ id: string; thoughtId: string }>(
      runner,
      "task",
      "thoughtId",
      "id, thoughtId",
      ids,
      {
        orderBySql: "id ASC",
        compare: (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        perParentLimit: 200,
      },
    ),
  ]);

  return rows.map((r) => ({
    ...r,
    replyCount: replyCounts.get(r.id) ?? 0,
    attachments: attachments.get(r.id) ?? [],
    tagLinks: tagLinks.get(r.id) ?? [],
    tasks: (tasks.get(r.id) ?? []).map((t) => ({ id: t.id })),
  }));
}

/** Root-thought feed with lookahead row. */
export const thoughtsQuery = defineSqlQuery({
  name: "thoughts",
  tables: ["thought", "thoughtAttachment", "thoughtTag", "tag", "task"],
  empty: [] as ThoughtFeedRow[],
  parseArgs: (raw) => pageArgs.parse(raw),
  run: async (runner, { limit }) => {
    const roots = await queryMergedWindow<ThoughtCardRow>(
      runner,
      (s) =>
        `SELECT ${THOUGHT_COLS}
         FROM ${s}.thought
         WHERE parentId IS NULL
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    return hydrateThoughtFeedRows(runner, roots);
  },
});

/** Flat reply window (oldest-first so every loaded descendant follows its parent). */
export const thoughtRepliesQuery = defineSqlQuery({
  name: "thoughtReplies",
  tables: ["thought", "thoughtAttachment", "thoughtTag", "tag", "task"],
  empty: [] as ThoughtReplyRow[],
  parseArgs: (raw) => replyPageArgs.parse(raw),
  run: async (runner, { limit }) => {
    const replies = await queryMergedWindow<ThoughtCardRow>(
      runner,
      (s) =>
        `SELECT ${THOUGHT_COLS}
         FROM ${s}.thought
         WHERE parentId IS NOT NULL
         ORDER BY createdAt ASC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpAscId((r) => r.createdAt),
      limit + 1,
    );
    return hydrateThoughtFeedRows(runner, replies);
  },
});

/** Single thought detail with direct replies, attachments, tags, history, tasks, and projects. */
export const thoughtQuery = defineSqlQuery({
  name: "thought",
  tables: ["thought", "thoughtAttachment", "thoughtTag", "tag", "thoughtHistory", "task", "project"],
  empty: null as ThoughtDetailRow | null,
  parseArgs: (raw) => thoughtIdArgs.parse(raw),
  run: async (runner, id) => {
    const found = await queryOneAcrossSchemas<ThoughtCardRow>(
      runner,
      (s) => `SELECT ${THOUGHT_COLS} FROM ${s}.thought WHERE id = ? LIMIT 1`,
      [id],
    );
    if (!found) return null;
    const root = found.row;

    const replies = await queryMergedWindow<ThoughtCardRow>(
      runner,
      (s) =>
        `SELECT ${THOUGHT_COLS}
         FROM ${s}.thought
         WHERE parentId = ?
         ORDER BY createdAt ASC, id ASC
         LIMIT ?`,
      [id, THOUGHT_REPLIES_LIMIT],
      cmpAscId((r) => r.createdAt),
      THOUGHT_REPLIES_LIMIT,
    );

    const allIds = [root.id, ...replies.map((r) => r.id)];

    const [replyCounts, attachments, tagLinks, history, tasks, projects] = await Promise.all([
      countGroupedByFk(runner, "thought", "parentId", allIds),
      queryGroupedByFk<ThoughtAttachment>(
        runner,
        "thoughtAttachment",
        "thoughtId",
        "id, thoughtId, storageKey, mediaType, fileName, createdAt, position",
        allIds,
        {
          orderBySql: "position ASC, id ASC",
          compare: (a, b) => (a.position !== b.position ? a.position - b.position : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          perParentLimit: 100,
        },
      ),
      hydrateTagLinks(runner, allIds),
      queryGroupedByFk<ThoughtHistory>(
        runner,
        "thoughtHistory",
        "thoughtId",
        "id, thoughtId, version, body, bodyHash, writtenAt, replacedAt",
        [root.id],
        {
          orderBySql: "version DESC, id ASC",
          compare: (a, b) => (b.version !== a.version ? b.version - a.version : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          perParentLimit: 500,
        },
      ),
      queryGroupedByFk<{ id: string; thoughtId: string; projectId: string | null }>(
        runner,
        "task",
        "thoughtId",
        "id, thoughtId, projectId",
        [root.id],
        {
          orderBySql: "id ASC",
          compare: (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          perParentLimit: 200,
        },
      ),
      queryGroupedByFk<{ id: string; thoughtId: string; status: string }>(
        runner,
        "project",
        "thoughtId",
        "id, thoughtId, status",
        [root.id],
        {
          orderBySql: "id ASC",
          compare: (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          perParentLimit: 200,
        },
      ),
    ]);

    return {
      ...root,
      replyCount: replyCounts.get(root.id) ?? 0,
      attachments: attachments.get(root.id) ?? [],
      tagLinks: tagLinks.get(root.id) ?? [],
      history: history.get(root.id) ?? [],
      tasks: (tasks.get(root.id) ?? []).map((t) => ({ id: t.id, projectId: t.projectId })),
      projects: (projects.get(root.id) ?? []).map((p) => ({ id: p.id, status: p.status })),
      replies: replies.map((r) => ({
        ...r,
        replyCount: replyCounts.get(r.id) ?? 0,
        attachments: attachments.get(r.id) ?? [],
        tagLinks: tagLinks.get(r.id) ?? [],
      })),
    };
  },
});
