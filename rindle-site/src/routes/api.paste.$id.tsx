import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/paste/$id")({
  server: {
    handlers: {
      GET: async ({ params }) =>
        (await import("../../server/paste-capability-http.ts")).handleApiPasteDetail(params.id),
    },
  },
});
