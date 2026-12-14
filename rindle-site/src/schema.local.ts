// Browser-authoritative Explore state types.
// These tables live in the browser's OPFS-backed `local_explore` sqlite-mvcc database
// (`schema/explore-local.sql`) and never cross the wire.

export type {
  ExploreEdgeRow,
  ExploreNodeRow,
  ExploreSessionRow,
  ExploreViewRow,
} from "../shared/db-types.ts";
