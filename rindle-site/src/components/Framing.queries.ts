// Named SQL views for the framing list, canvas/board detail, item picker, and thought expansion.
// React-free, shared by the browser Web Worker and SSR loaders.

import { z } from "zod";

import type { FramingEdge, FramingNode } from "../../shared/db-types.ts";
import { ITEM_KINDS } from "../../shared/item-kinds.ts";
import {
  cmpAscId,
  cmpDescId,
  countGroupedByFk,
  likeEscapePattern,
  queryMapByIds,
  queryMergedWindow,
  queryOneAcrossSchemas,
} from "../db/sql-helpers.ts";
import { defineSqlQuery } from "../db/types.ts";
import { hydrateFramingNodes, type FramingNodeWithTargets } from "./ItemCard.queries.ts";

export const FRAMINGS_LIMIT = 500;
export const FRAMING_NODE_LIMIT = 1_000;
export const FRAMING_EDGE_LIMIT = 5_000;
export const FRAMING_PICKER_PAGE_SIZE = 100;
export const FRAMING_PICKER_MAX_LIMIT = 1_000;
export const FRAMING_CONNECTION_LIMIT = 200;

export interface FramingsRow {
  id: string;
  authorId: string;
  name: string;
  description: string | null;
  private: number;
  defaultView: string;
  createdAt: number;
  updatedAt: number;
}

export interface FramingDetailRow extends FramingsRow {
  nodes: FramingNodeWithTargets[];
  edges: FramingEdge[];
}

export interface FramingThoughtPickerRow {
  id: string;
  body: string;
  createdAt: number;
  color: string | null;
  private: number;
}

export interface FramingPostPickerRow {
  id: string;
  title: string;
  date: string;
  description: string | null;
  tags: string;
  color: string | null;
}

export interface FramingPastePickerRow {
  id: string;
  title: string | null;
  excerpt: string;
  language: string;
  createdAt: number;
  shared: number;
}

export interface FramingConnectedThoughtRow {
  id: string;
  body: string;
  createdAt: number;
  color: string | null;
  private: number;
  replyCount: number;
}

export interface FramingThoughtConnectionEdge {
  id: string;
  sourceId: string;
  targetId: string;
  kind: string;
  createdAt: number;
  thought: FramingConnectedThoughtRow | null;
}

export interface FramingThoughtConnectionsRow {
  id: string;
  replies: FramingConnectedThoughtRow[];
  outbound: FramingThoughtConnectionEdge[];
  inbound: FramingThoughtConnectionEdge[];
}

export interface ItemCollectionsRow {
  id: string;
  framingId: string;
}

const framingListArgs = z.object({
  limit: z.number().int().min(1).max(FRAMINGS_LIMIT),
});
const framingIdArgs = z.string().min(1).max(500);
const pickerArgs = z.object({
  search: z.string().max(200),
  limit: z.number().int().min(1).max(FRAMING_PICKER_MAX_LIMIT),
});
const connectionArgs = z.object({
  id: z.string().max(500),
  limit: z.number().int().min(1).max(FRAMING_CONNECTION_LIMIT),
});
const itemCollectionsArgs = z.object({
  itemType: z.enum(ITEM_KINDS),
  itemId: z.string().min(1).max(500),
});

export const framingsQuery = defineSqlQuery({
  name: "framings",
  tables: ["framing"],
  empty: [] as FramingsRow[],
  parseArgs: (raw) => framingListArgs.parse(raw),
  run: (runner, { limit }) =>
    queryMergedWindow<FramingsRow>(
      runner,
      (s) =>
        `SELECT id, authorId, name, description, private, defaultView, createdAt, updatedAt
         FROM ${s}.framing
         ORDER BY updatedAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.updatedAt),
      limit + 1,
    ),
});

export const framingQuery = defineSqlQuery({
  name: "framing",
  tables: [
    "framing",
    "framingNode",
    "framingEdge",
    "thought",
    "thoughtAttachment",
    "thoughtEdge",
    "post",
    "paste",
    "project",
    "task",
    "question",
    "event",
    "location",
    "book",
    "movie",
    "album",
    "bookmark",
  ],
  empty: null as FramingDetailRow | null,
  parseArgs: (raw) => framingIdArgs.parse(raw),
  run: async (runner, id) => {
    const found = await queryOneAcrossSchemas<FramingsRow>(
      runner,
      (s) =>
        `SELECT id, authorId, name, description, private, defaultView, createdAt, updatedAt
         FROM ${s}.framing
         WHERE id = ?
         LIMIT 1`,
      [id],
    );
    if (!found) return null;
    const { schema, row } = found;

    const [rawNodes, edges] = await Promise.all([
      runner.query<FramingNode>(
        `SELECT id, framingId, itemType, itemId, x, y, width, height, position
         FROM ${schema}.framingNode
         WHERE framingId = ?
         ORDER BY position ASC, id ASC
         LIMIT ?`,
        [id, FRAMING_NODE_LIMIT],
      ),
      runner.query<FramingEdge>(
        `SELECT id, framingId, sourceNodeId, targetNodeId, label, sourceHandle, targetHandle, kind
         FROM ${schema}.framingEdge
         WHERE framingId = ?
         ORDER BY id ASC
         LIMIT ?`,
        [id, FRAMING_EDGE_LIMIT],
      ),
    ]);

    const nodes = await hydrateFramingNodes(runner, rawNodes);
    return { ...row, nodes, edges };
  },
});

export const framingThoughtsQuery = defineSqlQuery({
  name: "framingThoughts",
  tables: ["thought"],
  empty: [] as FramingThoughtPickerRow[],
  parseArgs: (raw) => pickerArgs.parse(raw),
  run: (runner, { search, limit }) => {
    const trimmed = search.trim();
    if (!trimmed) {
      return queryMergedWindow<FramingThoughtPickerRow>(
        runner,
        (s) =>
          `SELECT id, body, createdAt, color, private
           FROM ${s}.thought
           ORDER BY createdAt DESC, id ASC
           LIMIT ?`,
        [limit + 1],
        cmpDescId((r) => r.createdAt),
        limit + 1,
      );
    }
    const pattern = likeEscapePattern(trimmed);
    return queryMergedWindow<FramingThoughtPickerRow>(
      runner,
      (s) =>
        `SELECT id, body, createdAt, color, private
         FROM ${s}.thought
         WHERE body LIKE ? ESCAPE '\\'
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [pattern, limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
  },
});

export const framingPostsQuery = defineSqlQuery({
  name: "framingPosts",
  tables: ["post"],
  empty: [] as FramingPostPickerRow[],
  parseArgs: (raw) => pickerArgs.parse(raw),
  run: (runner, { search, limit }) => {
    const trimmed = search.trim();
    if (!trimmed) {
      return runner.query<FramingPostPickerRow>(
        `SELECT id, title, date, description, tags, color
         FROM main.post
         ORDER BY publishedAt DESC, id ASC
         LIMIT ?`,
        [limit + 1],
      );
    }
    return runner.query<FramingPostPickerRow>(
      `SELECT id, title, date, description, tags, color
       FROM main.post
       WHERE title LIKE ? ESCAPE '\\'
       ORDER BY publishedAt DESC, id ASC
       LIMIT ?`,
      [likeEscapePattern(trimmed), limit + 1],
    );
  },
});

export const framingPastesQuery = defineSqlQuery({
  name: "framingPastes",
  tables: ["paste"],
  empty: [] as FramingPastePickerRow[],
  parseArgs: (raw) => pickerArgs.parse(raw),
  run: (runner, { search, limit }) => {
    const trimmed = search.trim();
    if (!trimmed) {
      return queryMergedWindow<FramingPastePickerRow>(
        runner,
        (s) =>
          `SELECT id, title, excerpt, language, createdAt, shared
           FROM ${s}.paste
           ORDER BY createdAt DESC, id ASC
           LIMIT ?`,
        [limit + 1],
        cmpDescId((r) => r.createdAt),
        limit + 1,
      );
    }
    return queryMergedWindow<FramingPastePickerRow>(
      runner,
      (s) =>
        `SELECT id, title, excerpt, language, createdAt, shared
         FROM ${s}.paste
         WHERE title LIKE ? ESCAPE '\\'
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [likeEscapePattern(trimmed), limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
  },
});

interface RawEdgeRow {
  id: string;
  sourceId: string;
  targetId: string;
  kind: string;
  createdAt: number;
}

interface RawThoughtSummary {
  id: string;
  body: string;
  createdAt: number;
  color: string | null;
  private: number;
}

export const framingThoughtConnectionsQuery = defineSqlQuery({
  name: "framingThoughtConnections",
  tables: ["thought", "thoughtEdge"],
  empty: null as FramingThoughtConnectionsRow | null,
  parseArgs: (raw) => connectionArgs.parse(raw),
  run: async (runner, { id, limit }) => {
    if (!id) return null;
    const found = await queryOneAcrossSchemas<{ id: string }>(
      runner,
      (s) => `SELECT id FROM ${s}.thought WHERE id = ? LIMIT 1`,
      [id],
    );
    if (!found) return null;

    const [repliesRaw, outboundRaw, inboundRaw] = await Promise.all([
      queryMergedWindow<RawThoughtSummary>(
        runner,
        (s) =>
          `SELECT id, body, createdAt, color, private
           FROM ${s}.thought
           WHERE parentId = ?
           ORDER BY createdAt ASC, id ASC
           LIMIT ?`,
        [id, limit],
        cmpAscId((r) => r.createdAt),
        limit,
      ),
      queryMergedWindow<RawEdgeRow>(
        runner,
        (s) =>
          `SELECT id, sourceId, targetId, kind, createdAt
           FROM ${s}.thoughtEdge
           WHERE sourceId = ? AND kind = 'link'
           ORDER BY createdAt ASC, id ASC
           LIMIT ?`,
        [id, limit],
        cmpAscId((r) => r.createdAt),
        limit,
      ),
      queryMergedWindow<RawEdgeRow>(
        runner,
        (s) =>
          `SELECT id, sourceId, targetId, kind, createdAt
           FROM ${s}.thoughtEdge
           WHERE targetId = ? AND kind = 'link'
           ORDER BY createdAt ASC, id ASC
           LIMIT ?`,
        [id, limit],
        cmpAscId((r) => r.createdAt),
        limit,
      ),
    ]);

    const edgeThoughtIds = [
      ...outboundRaw.map((e) => e.targetId),
      ...inboundRaw.map((e) => e.sourceId),
    ];
    const edgeThoughts = await queryMapByIds<RawThoughtSummary>(
      runner,
      "thought",
      "id, body, createdAt, color, private",
      edgeThoughtIds,
    );

    const allReplyCountIds = [
      ...repliesRaw.map((r) => r.id),
      ...edgeThoughts.keys(),
    ];
    const replyCounts = await countGroupedByFk(runner, "thought", "parentId", allReplyCountIds);

    const toConnected = (t: RawThoughtSummary): FramingConnectedThoughtRow => ({
      ...t,
      replyCount: replyCounts.get(t.id) ?? 0,
    });

    return {
      id: found.row.id,
      replies: repliesRaw.map(toConnected),
      outbound: outboundRaw.map((e) => {
        const target = edgeThoughts.get(e.targetId);
        return { ...e, thought: target ? toConnected(target) : null };
      }),
      inbound: inboundRaw.map((e) => {
        const source = edgeThoughts.get(e.sourceId);
        return { ...e, thought: source ? toConnected(source) : null };
      }),
    };
  },
});

export const itemCollectionsQuery = defineSqlQuery({
  name: "itemCollections",
  tables: ["framingNode", "framing"],
  empty: [] as ItemCollectionsRow[],
  parseArgs: (raw) => itemCollectionsArgs.parse(raw),
  run: (runner, { itemType, itemId }) =>
    queryMergedWindow<ItemCollectionsRow>(
      runner,
      (s) =>
        `SELECT id, framingId
         FROM ${s}.framingNode
         WHERE itemType = ? AND itemId = ?
         ORDER BY framingId ASC, id ASC
         LIMIT ?`,
      [itemType, itemId, FRAMINGS_LIMIT],
      (a, b) =>
        a.framingId < b.framingId
          ? -1
          : a.framingId > b.framingId
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      FRAMINGS_LIMIT,
    ),
});
