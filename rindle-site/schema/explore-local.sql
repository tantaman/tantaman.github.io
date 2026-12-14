-- Browser-local OPFS schema for Explore trail state (ATTACHed as `local_explore`).
-- Never leaves the browser; partitioned per signed-in user (or "anonymous").

CREATE TABLE IF NOT EXISTS local_explore.exploreSession (
  id TEXT NOT NULL PRIMARY KEY,
  title TEXT NOT NULL,
  seedKind TEXT,
  seedItemId TEXT,
  seedQuery TEXT,
  createdAt REAL NOT NULL,
  updatedAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS local_explore.exploreNode (
  id TEXT NOT NULL PRIMARY KEY,
  sessionId TEXT NOT NULL,
  itemKind TEXT NOT NULL,
  itemId TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  pinned REAL NOT NULL DEFAULT 0,
  parentNodeId TEXT,
  discoveredBy TEXT NOT NULL,
  addedAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS local_explore.exploreEdge (
  id TEXT NOT NULL PRIMARY KEY,
  sessionId TEXT NOT NULL,
  sourceNodeId TEXT NOT NULL,
  targetNodeId TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT,
  score REAL,
  evidence TEXT,
  projectionVersion TEXT,
  accepted REAL NOT NULL DEFAULT 0,
  addedAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS local_explore.exploreView (
  id TEXT NOT NULL PRIMARY KEY,
  focusedNodeId TEXT,
  selectedNodeId TEXT,
  viewportX REAL NOT NULL DEFAULT 0,
  viewportY REAL NOT NULL DEFAULT 0,
  zoom REAL NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS local_explore.explore_session_updated
  ON exploreSession (updatedAt DESC, id);
CREATE INDEX IF NOT EXISTS local_explore.explore_node_by_session
  ON exploreNode (sessionId, addedAt, id);
CREATE INDEX IF NOT EXISTS local_explore.explore_edge_by_session
  ON exploreEdge (sessionId, addedAt, id);
