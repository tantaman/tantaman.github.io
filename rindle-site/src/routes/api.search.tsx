import { createFileRoute } from "@tanstack/react-router";

import {
  SEARCH_MAX_LIMIT,
  SEARCH_PAGE_SIZE,
  hybridSearchQuery,
  normalizeSearchTags,
  type HybridSearchRow,
} from "../components/Search.queries.ts";
import type { SqlRunner } from "../db/types.ts";
import { vectorToBase64 } from "../../shared/search-docs.ts";
import { canPublish } from "../../shared/auth.ts";

const MAX_QUERY_LEN = 200;

function parseTagsInput(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return normalizeSearchTags(raw.filter((item): item is string => typeof item === "string"));
  }
  if (typeof raw === "string") {
    return normalizeSearchTags(raw.split(","));
  }
  return [];
}

async function handleSearchRequest(
  request: Request,
  rawQuery: string,
  rawTags: unknown,
  rawLimit: unknown,
): Promise<Response> {
  const query = rawQuery.trim();
  const tags = parseTagsInput(rawTags);
  const parsedLimit = Number(rawLimit);
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(Math.trunc(parsedLimit), SEARCH_MAX_LIMIT))
    : SEARCH_PAGE_SIZE;

  if ((!query && tags.length === 0) || query.length > MAX_QUERY_LEN) {
    return Response.json(
      { ok: true, semantic: false, rows: [] as HybridSearchRow[] },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  const [{ resolveSessionIdentity }, { withServerRead }, { embedQueryText }] = await Promise.all([
    import("../../server/session.ts"),
    import("../../server/db/server-db.ts"),
    import("../../server/embeddings.ts"),
  ]);

  // Run session check and query embedding in parallel on the Worker isolate.
  // Skip AI embeddings for tag-only or 1-character queries.
  const [user, queryVec] = await Promise.all([
    resolveSessionIdentity(request).catch(() => null),
    query.length >= 2 ? embedQueryText(query).catch(() => null) : Promise.resolve(null),
  ]);
  const admin = canPublish(user ?? undefined);
  const vectorB64 = queryVec ? vectorToBase64(queryVec) : undefined;

  const bound = hybridSearchQuery({
    search: query,
    ...(tags.length > 0 ? { tags } : {}),
    limit,
    ...(vectorB64 ? { vectorB64 } : {}),
  });
  const rows = await withServerRead(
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
    {
      ok: true,
      semantic: Boolean(vectorB64),
      rows,
    },
    {
      status: 200,
      headers: {
        "Cache-Control": admin ? "private, no-store" : "private, max-age=30",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

export const Route = createFileRoute("/api/search")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const repeated = url.searchParams.getAll("tag");
        const csv = url.searchParams.get("tags");
        const rawTags = [...repeated, ...(csv ? csv.split(",") : [])];
        return handleSearchRequest(
          request,
          url.searchParams.get("q") ?? "",
          rawTags,
          url.searchParams.get("limit"),
        );
      },
      POST: async ({ request }) => {
        const origin = request.headers.get("Origin");
        const requestOrigin = new URL(request.url).origin;
        if (origin && origin !== requestOrigin) {
          return Response.json(
            { ok: false, error: "Forbidden" },
            { status: 403, headers: { "Cache-Control": "no-store" } },
          );
        }
        const body = (await request.json().catch(() => null)) as {
          query?: unknown;
          tags?: unknown;
          limit?: unknown;
        } | null;
        const query = typeof body?.query === "string" ? body.query : "";
        return handleSearchRequest(request, query, body?.tags, body?.limit);
      },
    },
  },
});
