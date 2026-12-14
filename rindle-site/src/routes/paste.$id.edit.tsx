import { Link, createFileRoute } from "@tanstack/react-router";
import { authClient } from "../auth-client.ts";
import { pasteQuery } from "../components/Paste.queries.ts";
import { PasteEditor } from "../components/PasteEditor.tsx";
import { useSqlQuery } from "../db/react.tsx";
import { db } from "../db/tanstack.ts";
import { useHydrated } from "../lib/hydration.ts";

export const Route = createFileRoute("/paste/$id/edit")({
  loader: db.loader({ query: ({ params }) => pasteQuery(params.id) }),
  component: EditPaste,
});
function EditPaste() {
  const { id } = Route.useParams();
  const { data: session, isPending } = authClient.useSession();
  const hydrated = useHydrated();
  const [source, { status }] = useSqlQuery(pasteQuery, id);
  if (!hydrated || isPending) return <p className="paste-empty">Opening editor…</p>;
  if (session?.user.role !== "admin") return <section className="paste-gate"><h1>Sign in as admin to edit this paste.</h1><Link to="/login">Open sign in →</Link></section>;
  if (!source) return <p className="paste-empty">{status === "complete" ? "Paste not found." : "Loading paste…"}</p>;
  return <PasteEditor key={id} source={source} recent={[]} editing />;
}
