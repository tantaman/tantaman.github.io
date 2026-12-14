import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/paste/$id/diff")({
  server: {
    handlers: {
      GET: async ({ params }) =>
        (await import("../../server/paste-capability-http.ts")).handleApiPasteDiff(params.id),
    },
  },
});
