import { Link, createFileRoute } from "@tanstack/react-router";

import { authClient } from "../auth-client.ts";
import {
  PASTES_RECENT_LIMIT,
  pasteQuery,
  pastesQuery,
} from "../components/Paste.queries.ts";
import { PasteEditor } from "../components/PasteEditor.tsx";
import { useSqlQuery } from "../db/react.tsx";
import { db } from "../db/tanstack.ts";
import { useHydrated } from "../lib/hydration.ts";

export const Route = createFileRoute("/paste/fork/$id")({
  loader: db.loader({
    query: ({ params }) => [
      pasteQuery(params.id),
      pastesQuery({ limit: PASTES_RECENT_LIMIT }),
    ],
  }),
  component: ForkPaste,
});

function ForkPaste() {
  const { id } = Route.useParams();
  const { data: session, isPending } = authClient.useSession();
  const hydrated = useHydrated();
  if (!hydrated || isPending) return <p className="paste-empty">Opening paste…</p>;
  if (session?.user.role !== "admin") {
    return (
      <section className="paste-gate">
        <h1>Sign in to fork this paste.</h1>
        <Link to="/login">Open sign in →</Link>
      </section>
    );
  }
  return <ForkPasteEditor id={id} />;
}

function ForkPasteEditor({ id }: { id: string }) {
  const [source, { status }] = useSqlQuery(pasteQuery, id);
  const [recent] = useSqlQuery(pastesQuery, { limit: PASTES_RECENT_LIMIT });
  if (!source) return <p className="paste-empty">{status === "complete" ? "Paste not found." : "Loading paste…"}</p>;
  return <PasteEditor source={source} recent={recent.slice(0, PASTES_RECENT_LIMIT)} />;
}
