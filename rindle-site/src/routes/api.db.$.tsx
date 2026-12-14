import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/db/$")({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        (await import("../../server/db/r2-proxy.ts")).handleDbProxy(request, params._splat ?? ""),
      HEAD: async ({ request, params }) =>
        (await import("../../server/db/r2-proxy.ts")).handleDbProxy(request, params._splat ?? ""),
    },
  },
});
