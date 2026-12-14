// Named, bounded SQL views used to hydrate the browser-local Explore graph and fan out from its
// focused node across `main` (and attached `priv` when admin).

import { z } from "zod";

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

export const EXPLORE_MAX_NODES = 200;
export const EXPLORE_NEARBY_LIMIT = 36;
export const EXPLORE_CONNECTION_LIMIT = 40;
export const EXPLORE_CLUSTER_LIMIT = 4;
export const EXPLORE_CLUSTER_MEMBER_LIMIT = 16;
export const EXPLORE_CURATED_LIMIT = 8;
export const EXPLORE_CURATED_NODE_LIMIT = 32;

const itemKind = z.enum(["thought", "post", "paste"]);
const idsArgs = z.object({
  ids: z.array(z.string().min(1).max(500)).max(EXPLORE_MAX_NODES),
});
const connectionArgs = z.object({
  id: z.string().max(500),
  limit: z.number().int().min(1).max(EXPLORE_CONNECTION_LIMIT),
});
const neighborhoodArgs = z.object({
  from: z.number().finite(),
  to: z.number().finite(),
  limit: z.number().int().min(1).max(EXPLORE_NEARBY_LIMIT),
});
const itemArgs = z.object({
  kind: itemKind,
  id: z.string().max(500),
});

export interface ExploreThoughtRow {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  color: string | null;
  private: number;
  replyCount: number;
  linkCount: number;
  backlinkCount: number;
}

export interface ExplorePostRow {
  id: string;
  title: string;
  date: string;
  publishedAt: number;
  description: string | null;
  tags: string;
  color: string | null;
}

export interface ExplorePasteRow {
  id: string;
  title: string | null;
  excerpt: string;
  language: string;
  createdAt: number;
  sharedAt: number | null;
  parentId: string | null;
  forkCount: number;
}

export interface ExploreThoughtStub {
  id: string;
  body: string;
  createdAt: number;
  color: string | null;
  private: number;
}

export interface ExploreThoughtEdgeItem {
  id: string;
  sourceId: string;
  targetId: string;
  kind: string;
  createdAt: number;
  thought: ExploreThoughtStub | null;
}

export interface ExploreThoughtConnectionsRow {
  id: string;
  parent: ExploreThoughtStub | null;
  replies: ExploreThoughtStub[];
  outbound: ExploreThoughtEdgeItem[];
  inbound: ExploreThoughtEdgeItem[];
}

export type ExploreThoughtConnections = ExploreThoughtConnectionsRow | null;

export interface ExplorePasteStub {
  id: string;
  title: string | null;
  excerpt: string;
  language: string;
  createdAt: number;
  sharedAt: number | null;
  parentId: string | null;
}

export interface ExplorePasteConnectionsRow {
  id: string;
  parent: ExplorePasteStub | null;
  children: ExplorePasteStub[];
}

export type ExplorePasteConnections = ExplorePasteConnectionsRow | null;

export interface ExploreClusterMemberRow {
  id: string;
  itemKind: string;
  itemId: string;
  rank: number;
  distance: number;
  title: string | null;
  preview: string;
  projectionVersion: string;
}

export interface ExploreClusterRow {
  id: string;
  clusterId: string;
  rank: number;
  distance: number;
  projectionVersion: string;
  cluster: {
    id: string;
    label: string | null;
    projectionVersion: string;
    members: ExploreClusterMemberRow[];
  } | null;
}

export interface ExploreCuratedRow {
  id: string;
  framingId: string;
  itemType: string;
  itemId: string;
  framing: {
    id: string;
    name: string;
    nodes: Array<{ id: string; itemType: string; itemId: string }>;
  } | null;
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

export const exploreThoughtsByIdsQuery = defineSqlQuery({
  name: "exploreThoughtsByIds",
  tables: ["thought", "thoughtEdge"],
  empty: [] as ExploreThoughtRow[],
  parseArgs: (raw) => idsArgs.parse(raw),
  run: async (runner, { ids }) => {
    if (ids.length === 0) return [];
    type RawThought = Omit<ExploreThoughtRow, "replyCount" | "linkCount" | "backlinkCount">;
    const map = await queryMapByIds<RawThought>(
      runner,
      "thought",
      "id, body, createdAt, updatedAt, color, private",
      ids,
    );
    const rows = [...map.values()].sort(cmpDescId((r) => r.createdAt)).slice(0, EXPLORE_MAX_NODES);
    if (rows.length === 0) return [];
    const foundIds = rows.map((r) => r.id);
    const [replyCounts, linkCounts, backlinkCounts] = await Promise.all([
      countGroupedByFk(runner, "thought", "parentId", foundIds),
      countGroupedByFk(runner, "thoughtEdge", "sourceId", foundIds, { extraWhereSql: "kind = 'link'" }),
      countGroupedByFk(runner, "thoughtEdge", "targetId", foundIds, { extraWhereSql: "kind = 'link'" }),
    ]);
    return rows.map((r) => ({
      ...r,
      replyCount: replyCounts.get(r.id) ?? 0,
      linkCount: linkCounts.get(r.id) ?? 0,
      backlinkCount: backlinkCounts.get(r.id) ?? 0,
    }));
  },
});

export const explorePostsByIdsQuery = defineSqlQuery({
  name: "explorePostsByIds",
  tables: ["post"],
  empty: [] as ExplorePostRow[],
  parseArgs: (raw) => idsArgs.parse(raw),
  run: async (runner, { ids }) => {
    if (ids.length === 0) return [];
    const map = await queryMapByIds<ExplorePostRow>(
      runner,
      "post",
      "id, title, date, publishedAt, description, tags, color",
      ids,
      false,
    );
    return [...map.values()].sort(cmpDescId((r) => r.publishedAt)).slice(0, EXPLORE_MAX_NODES);
  },
});

export const explorePastesByIdsQuery = defineSqlQuery({
  name: "explorePastesByIds",
  tables: ["paste"],
  empty: [] as ExplorePasteRow[],
  parseArgs: (raw) => idsArgs.parse(raw),
  run: async (runner, { ids }) => {
    if (ids.length === 0) return [];
    const map = await queryMapByIds<ExplorePasteStub>(
      runner,
      "paste",
      "id, title, excerpt, language, createdAt, sharedAt, parentId",
      ids,
    );
    const rows = [...map.values()].sort(cmpDescId((r) => r.createdAt)).slice(0, EXPLORE_MAX_NODES);
    if (rows.length === 0) return [];
    const forkCounts = await countGroupedByFk(runner, "paste", "parentId", rows.map((r) => r.id));
    return rows.map((r) => ({
      ...r,
      forkCount: forkCounts.get(r.id) ?? 0,
    }));
  },
});

interface RawEdge {
  id: string;
  sourceId: string;
  targetId: string;
  kind: string;
  createdAt: number;
}

export const exploreThoughtConnectionsQuery = defineSqlQuery({
  name: "exploreThoughtConnections",
  tables: ["thought", "thoughtEdge"],
  empty: null as ExploreThoughtConnections,
  parseArgs: (raw) => connectionArgs.parse(raw),
  run: async (runner, { id, limit }) => {
    if (!id) return null;
    const found = await queryOneAcrossSchemas<{ id: string; parentId: string | null }>(
      runner,
      (s) => `SELECT id, parentId FROM ${s}.thought WHERE id = ? LIMIT 1`,
      [id],
    );
    if (!found) return null;

    const [parentFound, replies, outboundRaw, inboundRaw] = await Promise.all([
      found.row.parentId
        ? queryOneAcrossSchemas<ExploreThoughtStub>(
            runner,
            (s) => `SELECT id, body, createdAt, color, private FROM ${s}.thought WHERE id = ? LIMIT 1`,
            [found.row.parentId],
          )
        : Promise.resolve(null),
      queryMergedWindow<ExploreThoughtStub>(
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
      queryMergedWindow<RawEdge>(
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
      queryMergedWindow<RawEdge>(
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

    const linkedIds = [
      ...outboundRaw.map((e) => e.targetId),
      ...inboundRaw.map((e) => e.sourceId),
    ];
    const linkedThoughts = await queryMapByIds<ExploreThoughtStub>(
      runner,
      "thought",
      "id, body, createdAt, color, private",
      linkedIds,
    );

    return {
      id: found.row.id,
      parent: parentFound?.row ?? null,
      replies,
      outbound: outboundRaw.map((e) => ({ ...e, thought: linkedThoughts.get(e.targetId) ?? null })),
      inbound: inboundRaw.map((e) => ({ ...e, thought: linkedThoughts.get(e.sourceId) ?? null })),
    };
  },
});

export const explorePasteConnectionsQuery = defineSqlQuery({
  name: "explorePasteConnections",
  tables: ["paste"],
  empty: null as ExplorePasteConnections,
  parseArgs: (raw) => connectionArgs.parse(raw),
  run: async (runner, { id, limit }) => {
    if (!id) return null;
    const found = await queryOneAcrossSchemas<{ id: string; parentId: string | null }>(
      runner,
      (s) => `SELECT id, parentId FROM ${s}.paste WHERE id = ? LIMIT 1`,
      [id],
    );
    if (!found) return null;

    const [parentFound, children] = await Promise.all([
      found.row.parentId
        ? queryOneAcrossSchemas<ExplorePasteStub>(
            runner,
            (s) =>
              `SELECT id, title, excerpt, language, createdAt, sharedAt, parentId
               FROM ${s}.paste WHERE id = ? LIMIT 1`,
            [found.row.parentId],
          )
        : Promise.resolve(null),
      queryMergedWindow<ExplorePasteStub>(
        runner,
        (s) =>
          `SELECT id, title, excerpt, language, createdAt, sharedAt, parentId
           FROM ${s}.paste
           WHERE parentId = ?
           ORDER BY createdAt ASC, id ASC
           LIMIT ?`,
        [id, limit],
        cmpAscId((r) => r.createdAt),
        limit,
      ),
    ]);

    return {
      id: found.row.id,
      parent: parentFound?.row ?? null,
      children,
    };
  },
});

export const exploreNearbyThoughtsQuery = defineSqlQuery({
  name: "exploreNearbyThoughts",
  tables: ["thought"],
  empty: [] as ExploreThoughtStub[],
  parseArgs: (raw) => neighborhoodArgs.parse(raw),
  run: (runner, { from, to, limit }) =>
    queryMergedWindow<ExploreThoughtStub>(
      runner,
      (s) =>
        `SELECT id, body, createdAt, color, private
         FROM ${s}.thought
         WHERE (createdAt >= ? AND createdAt <= ?)
            OR (createdAt >= ? AND createdAt <= ?)
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [from, to, from / 1_000, to / 1_000, limit],
      cmpDescId((r) => r.createdAt),
      limit,
    ),
});

export const exploreNearbyPostsQuery = defineSqlQuery({
  name: "exploreNearbyPosts",
  tables: ["post"],
  empty: [] as ExplorePostRow[],
  parseArgs: (raw) => neighborhoodArgs.parse(raw),
  run: (runner, { from, to, limit }) =>
    runner.query<ExplorePostRow>(
      `SELECT id, title, date, publishedAt, description, tags, color
       FROM main.post
       WHERE publishedAt >= ? AND publishedAt <= ?
       ORDER BY publishedAt DESC, id ASC
       LIMIT ?`,
      [from, to, limit],
    ),
});

export const exploreNearbyPastesQuery = defineSqlQuery({
  name: "exploreNearbyPastes",
  tables: ["paste"],
  empty: [] as ExplorePasteStub[],
  parseArgs: (raw) => neighborhoodArgs.parse(raw),
  run: async (runner, { from, to, limit }) => {
    const superseded = await loadSupersededPasteIds(runner, runner.admin);
    const rows = await queryMergedWindow<ExplorePasteStub>(
      runner,
      (s) =>
        `SELECT id, title, excerpt, language, createdAt, sharedAt, parentId
         FROM ${s}.paste
         WHERE createdAt >= ? AND createdAt <= ?
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [from, to, limit + superseded.size],
      cmpDescId((r) => r.createdAt),
    );
    return rows.filter((r) => !superseded.has(r.id)).slice(0, limit);
  },
});

interface RawMembership {
  id: string;
  clusterId: string;
  rank: number;
  distance: number;
  projectionVersion: string;
}

export const exploreClustersQuery = defineSqlQuery({
  name: "exploreClusters",
  tables: ["cluster", "clusterMembership"],
  empty: [] as ExploreClusterRow[],
  parseArgs: (raw) => itemArgs.parse(raw),
  run: async (runner, { kind, id }) => {
    if (!runner.admin || !id) return [];
    const memberships = await queryMergedWindow<RawMembership>(
      runner,
      (s) =>
        `SELECT id, clusterId, rank, distance, projectionVersion
         FROM ${s}.clusterMembership
         WHERE itemKind = ? AND itemId = ?
         ORDER BY rank ASC, id ASC
         LIMIT ?`,
      [kind, id, EXPLORE_CLUSTER_LIMIT],
      cmpAscId((r) => r.rank),
      EXPLORE_CLUSTER_LIMIT,
      true,
    );
    if (memberships.length === 0) return [];

    const clusterIds = memberships.map((m) => m.clusterId);
    const [clustersById, membersByCluster] = await Promise.all([
      queryMapByIds<{ id: string; label: string | null; projectionVersion: string }>(
        runner,
        "cluster",
        "id, label, projectionVersion",
        clusterIds,
        true,
      ),
      queryGroupedByFk<ExploreClusterMemberRow & { clusterId: string }>(
        runner,
        "clusterMembership",
        "clusterId",
        "id, clusterId, itemKind, itemId, rank, distance, title, preview, projectionVersion",
        clusterIds,
        {
          includePriv: true,
          orderBySql: "distance ASC, id ASC",
          compare: cmpAscId((r) => r.distance),
          perParentLimit: EXPLORE_CLUSTER_MEMBER_LIMIT,
        },
      ),
    ]);

    return memberships.map((m) => {
      const c = clustersById.get(m.clusterId);
      const members = (membersByCluster.get(m.clusterId) ?? []).map(
        ({ id: mId, itemKind: ik, itemId: ii, rank, distance, title, preview, projectionVersion }) => ({
          id: mId,
          itemKind: ik,
          itemId: ii,
          rank,
          distance,
          title,
          preview,
          projectionVersion,
        }),
      );
      return {
        ...m,
        cluster: c ? { ...c, members } : null,
      };
    });
  },
});

interface RawCuratedNode {
  id: string;
  framingId: string;
  itemType: string;
  itemId: string;
}

export const exploreCuratedConnectionsQuery = defineSqlQuery({
  name: "exploreCuratedConnections",
  tables: ["framing", "framingNode"],
  empty: [] as ExploreCuratedRow[],
  parseArgs: (raw) => itemArgs.parse(raw),
  run: async (runner, { kind, id }) => {
    if (!runner.admin || !id) return [];
    const hits = await queryMergedWindow<RawCuratedNode>(
      runner,
      (s) =>
        `SELECT id, framingId, itemType, itemId
         FROM ${s}.framingNode
         WHERE itemType = ? AND itemId = ?
         ORDER BY id ASC
         LIMIT ?`,
      [kind, id, EXPLORE_CURATED_LIMIT],
      (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      EXPLORE_CURATED_LIMIT,
      true,
    );
    if (hits.length === 0) return [];

    const framingIds = hits.map((h) => h.framingId);
    const [framingsById, nodesByFraming] = await Promise.all([
      queryMapByIds<{ id: string; name: string }>(runner, "framing", "id, name", framingIds, true),
      queryGroupedByFk<{ id: string; framingId: string; itemType: string; itemId: string }>(
        runner,
        "framingNode",
        "framingId",
        "id, framingId, itemType, itemId",
        framingIds,
        {
          includePriv: true,
          orderBySql: "id ASC",
          compare: (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          perParentLimit: EXPLORE_CURATED_NODE_LIMIT,
        },
      ),
    ]);

    return hits.map((h) => {
      const f = framingsById.get(h.framingId);
      const nodes = (nodesByFraming.get(h.framingId) ?? []).map(({ id: nId, itemType, itemId }) => ({
        id: nId,
        itemType,
        itemId,
      }));
      return {
        ...h,
        framing: f ? { ...f, nodes } : null,
      };
    });
  },
});
