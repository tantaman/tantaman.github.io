import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/mutate")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const [{ httpErrorOf, runAuthoritativeMutation }, { resolveSessionIdentity }] = await Promise.all([
          import("../../server/mutations.ts"),
          import("../../server/session.ts"),
        ]);
        try {
          const origin = request.headers.get("Origin");
          if (!origin || origin !== new URL(request.url).origin) {
            return Response.json({ error: "Forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } });
          }

          const body = (await request.json().catch(() => null)) as { name?: unknown; args?: unknown } | null;
          if (!body || typeof body.name !== "string") {
            return Response.json(
              { error: "Request body must include a mutation name." },
              { status: 400, headers: { "Cache-Control": "no-store" } },
            );
          }

          const user = (await resolveSessionIdentity(request)) ?? undefined;
          const result = await runAuthoritativeMutation(body.name, body.args, user);
          return Response.json(result, {
            status: 200,
            headers: { "Cache-Control": "no-store" },
          });
        } catch (err) {
          const { status, message } = httpErrorOf(err);
          return Response.json(
            { error: message },
            { status, headers: { "Cache-Control": "no-store" } },
          );
        }
      },
    },
  },
});
