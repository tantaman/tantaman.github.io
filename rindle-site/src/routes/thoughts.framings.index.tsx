import { createFileRoute } from "@tanstack/react-router";

import { FRAMINGS_LIMIT, framingsQuery } from "../components/Framing.queries.ts";
import { FramingsListView } from "../components/FramingsListView.tsx";
import { useThoughtsFeed } from "../components/ThoughtsFeed.tsx";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/framings/")({
  loader: db.loader({
    query: () => framingsQuery({ limit: FRAMINGS_LIMIT }),
  }),
  component: FramingsRoute,
});

function FramingsRoute() {
  const { isAdmin } = useThoughtsFeed();
  return <FramingsListView isAdmin={isAdmin} />;
}
