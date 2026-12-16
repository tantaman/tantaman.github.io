import { createFileRoute } from "@tanstack/react-router";

import {
  SEARCH_MAX_LIMIT,
  SEARCH_PAGE_SIZE,
  filtersToSearchArgs,
  hasActiveSearchFilters,
  hybridSearchQuery,
  normalizeSearchFilters,
  normalizeSearchTypes,
  type HybridSearchRow,
  type SearchFilters,
} from "../components/Search.queries.ts";
import type { SqlRunner } from "../db/types.ts";
import { vectorToBase64 } from "../../shared/search-docs.ts";
import { canPublish } from "../../shared/auth.ts";

const MAX_QUERY_LEN = 200;

function parseStringList(raw: unknown, splitComma = true): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (typeof raw === "string") {
    return splitComma ? raw.split(",") : [raw];
  }
  return [];
}

async function handleSearchRequest(
  request: Request,
  rawQuery: string,
  rawFilters: SearchFilters,
  rawLimit: unknown,
): Promise<Response> {
  const query = rawQuery.trim();
  const filters = normalizeSearchFilters(rawFilters);
  const parsedLimit = Number(rawLimit);
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(Math.trunc(parsedLimit), SEARCH_MAX_LIMIT))
    : SEARCH_PAGE_SIZE;

  if ((!query && !hasActiveSearchFilters(filters)) || query.length > MAX_QUERY_LEN) {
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
  // Skip AI embeddings for facet-only or 1-character queries.
  const [user, queryVec] = await Promise.all([
    resolveSessionIdentity(request).catch(() => null),
    query.length >= 2 ? embedQueryText(query).catch(() => null) : Promise.resolve(null),
  ]);
  const admin = canPublish(user ?? undefined);
  const vectorB64 = queryVec ? vectorToBase64(queryVec) : undefined;

  const bound = hybridSearchQuery({
    search: query,
    ...filtersToSearchArgs(filters),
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
        const readMulti = (singular: string, plural: string) => [
          ...url.searchParams.getAll(singular),
          ...(url.searchParams.get(plural)?.split(",") ?? []),
        ];
        const rawTypes = readMulti("type", "types");
        return handleSearchRequest(
          request,
          url.searchParams.get("q") ?? "",
          {
            tags: readMulti("tag", "tags"),
            concerns: readMulti("concern", "concerns"),
            types: normalizeSearchTypes(rawTypes),
            forms: readMulti("form", "forms"),
            authors: readMulti("author", "authors"),
            titles: url.searchParams.getAll("title"),
          },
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
          concerns?: unknown;
          types?: unknown;
          forms?: unknown;
          authors?: unknown;
          titles?: unknown;
          limit?: unknown;
        } | null;
        const query = typeof body?.query === "string" ? body.query : "";
        return handleSearchRequest(
          request,
          query,
          {
            tags: parseStringList(body?.tags),
            concerns: parseStringList(body?.concerns),
            types: normalizeSearchTypes(parseStringList(body?.types)),
            forms: parseStringList(body?.forms),
            authors: parseStringList(body?.authors),
            titles: parseStringList(body?.titles, false),
          },
          body?.limit,
        );
      },
    },
  },
});
