// Browser-local Explore graph queries over the OPFS-backed `local_explore` sqlite-mvcc database.
// Always returns empty on SSR (`!runner.isBrowser`).

import { z } from "zod";

import type {
  ExploreEdgeRow,
  ExploreNodeRow,
  ExploreSessionRow,
  ExploreViewRow,
} from "../schema.local.ts";
import { defineSqlQuery } from "../db/types.ts";

export const localExploreSessionsQuery = defineSqlQuery({
  name: "localExploreSessions",
  tables: ["exploreSession"],
  empty: [] as ExploreSessionRow[],
  parseArgs: (raw) => z.object({}).parse(raw),
  run: (runner) => {
    if (!runner.isBrowser) return Promise.resolve([]);
    return runner.query<ExploreSessionRow>(
      `SELECT id, title, seedKind, seedItemId, seedQuery, createdAt, updatedAt
       FROM local_explore.exploreSession
       ORDER BY updatedAt DESC, id ASC
       LIMIT 100`,
    );
  },
});

export const localExploreNodesQuery = defineSqlQuery({
  name: "localExploreNodes",
  tables: ["exploreNode"],
  empty: [] as ExploreNodeRow[],
  parseArgs: (raw) => z.object({ sessionId: z.string() }).parse(raw),
  run: (runner, { sessionId }) => {
    if (!runner.isBrowser || !sessionId) return Promise.resolve([]);
    return runner.query<ExploreNodeRow>(
      `SELECT id, sessionId, itemKind, itemId, x, y, pinned, parentNodeId, discoveredBy, addedAt
       FROM local_explore.exploreNode
       WHERE sessionId = ?
       ORDER BY addedAt ASC, id ASC
       LIMIT 200`,
      [sessionId],
    );
  },
});

export const localExploreEdgesQuery = defineSqlQuery({
  name: "localExploreEdges",
  tables: ["exploreEdge"],
  empty: [] as ExploreEdgeRow[],
  parseArgs: (raw) => z.object({ sessionId: z.string() }).parse(raw),
  run: (runner, { sessionId }) => {
    if (!runner.isBrowser || !sessionId) return Promise.resolve([]);
    return runner.query<ExploreEdgeRow>(
      `SELECT id, sessionId, sourceNodeId, targetNodeId, kind, label, score, evidence, projectionVersion, accepted, addedAt
       FROM local_explore.exploreEdge
       WHERE sessionId = ?
       ORDER BY addedAt ASC, id ASC
       LIMIT 1000`,
      [sessionId],
    );
  },
});

export const localExploreViewQuery = defineSqlQuery({
  name: "localExploreView",
  tables: ["exploreView"],
  empty: null as ExploreViewRow | null,
  parseArgs: (raw) => z.object({ id: z.string() }).parse(raw),
  run: (runner, { id }) => {
    if (!runner.isBrowser || !id) return Promise.resolve(null);
    return runner.queryOne<ExploreViewRow>(
      `SELECT id, focusedNodeId, selectedNodeId, viewportX, viewportY, zoom
       FROM local_explore.exploreView
       WHERE id = ?
       LIMIT 1`,
      [id],
    );
  },
});
