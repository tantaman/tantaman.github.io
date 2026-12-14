// Server-side SSR query preloader backed by the warm per-isolate `sqlite-mvcc` handle.
//
// SSR reads run under an anonymous principal (`admin: false`) so public HTML never embeds private
// thoughts, framings, or unlisted paste feeds. Exact-ID paste capability queries (`paste`,
// `pasteDiff`, `pasteComments`) opt into `capabilityRead: true` so direct SSR visits to an unlisted
// `/paste/<id>` URL render on first paint.

import { withServerRead } from "../server/db/server-db.ts";
import type { BoundQuery, DehydratedSeed, SqlRunner } from "./db/types.ts";

const CAPABILITY_QUERY_NAMES = new Set(["paste", "pasteDiff", "pasteComments"]);

export async function preloadQueries(
  queries: readonly BoundQuery<any, any>[],
): Promise<DehydratedSeed> {
  const entries: Record<string, unknown> = {};
  if (queries.length === 0) return { __mvccSeed: true, entries };

  const needsPrivate = queries.some((q) => CAPABILITY_QUERY_NAMES.has(q.def.name));

  await withServerRead(
    async (db) => {
      const publicRunner: SqlRunner = {
        query: (sql, params) => db.query(sql, params),
        queryOne: (sql, params) => db.queryOne(sql, params),
        admin: false,
        isBrowser: false,
        capabilityRead: false,
      };
      const capabilityRunner: SqlRunner = {
        query: (sql, params) => db.query(sql, params),
        queryOne: (sql, params) => db.queryOne(sql, params),
        admin: false,
        isBrowser: false,
        capabilityRead: true,
      };

      for (const bound of queries) {
        const runner = CAPABILITY_QUERY_NAMES.has(bound.def.name) ? capabilityRunner : publicRunner;
        try {
          entries[bound.key] = await bound.def.run(runner, bound.args);
        } catch (err) {
          console.error(
            `[ssr] preload failed for ${bound.def.name}; rendering without first-paint seed:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    },
    { includePrivate: needsPrivate },
  );

  return { __mvccSeed: true, entries };
}
