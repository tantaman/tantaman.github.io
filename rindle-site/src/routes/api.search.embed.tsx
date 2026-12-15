import { createFileRoute } from "@tanstack/react-router";

import { EMBEDDING_DIMS, EMBEDDING_MODEL, vectorToBase64 } from "../../shared/search-docs.ts";

const MAX_QUERY_LEN = 200;

export const Route = createFileRoute("/api/search/embed")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const origin = request.headers.get("Origin");
        const requestOrigin = new URL(request.url).origin;
        if (origin && origin !== requestOrigin) {
          return Response.json(
            { ok: false, error: "Forbidden" },
            { status: 403, headers: { "Cache-Control": "no-store" } },
          );
        }

        const body = (await request.json().catch(() => null)) as { query?: unknown } | null;
        const raw = typeof body?.query === "string" ? body.query.trim() : "";
        if (raw.length < 2 || raw.length > MAX_QUERY_LEN) {
          return Response.json(
            { ok: true, available: false, vectorB64: null },
            { status: 200, headers: { "Cache-Control": "no-store" } },
          );
        }

        const { embedQueryText } = await import("../../server/embeddings.ts");
        const vec = await embedQueryText(raw);
        if (!vec) {
          return Response.json(
            { ok: true, available: false, vectorB64: null },
            { status: 200, headers: { "Cache-Control": "no-store" } },
          );
        }

        return Response.json(
          {
            ok: true,
            available: true,
            model: EMBEDDING_MODEL,
            dims: EMBEDDING_DIMS,
            vectorB64: vectorToBase64(vec),
          },
          {
            status: 200,
            headers: {
              "Cache-Control": "private, max-age=300",
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      },
    },
  },
});
