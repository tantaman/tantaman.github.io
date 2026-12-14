import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/paste/$id/comments")({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        (await import("../../server/paste-capability-http.ts")).handleApiPasteComments(request, params.id),
    },
  },
});
