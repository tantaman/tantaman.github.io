import { createFileRoute } from "@tanstack/react-router";

import { searchFacetsQuery } from "../components/Search.queries.ts";
import type { SqlRunner } from "../db/types.ts";
import { canPublish } from "../../shared/auth.ts";

export const Route = createFileRoute("/api/search/tags")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const [{ resolveSessionIdentity }, { withServerRead }] = await Promise.all([
          import("../../server/session.ts"),
          import("../../server/db/server-db.ts"),
        ]);

        const user = await resolveSessionIdentity(request).catch(() => null);
        const admin = canPublish(user ?? undefined);
        const bound = searchFacetsQuery({});

        const catalog = await withServerRead(
          (db) => {
            const runner: SqlRunner = {
              query: (sql, params) => db.query(sql, params),
              queryOne: (sql, params) => db.queryOne(sql, params),
              admin,
              isBrowser: false,
              capabilityRead: false,
            };
            return bound.def.run(runner, bound.args);
          },
          { includePrivate: admin, fresh: admin },
        );

        return Response.json(
          { ok: true, tags: catalog.tags, catalog },
          {
            status: 200,
            headers: {
              "Cache-Control": admin ? "private, no-store" : "private, max-age=60",
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      },
    },
  },
});
