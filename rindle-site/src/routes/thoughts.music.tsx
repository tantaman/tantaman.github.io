import { createFileRoute } from "@tanstack/react-router";

import { AlbumsEnrichmentView } from "../components/ThoughtEnrichmentViews.tsx";
import {
  ENRICHMENT_PAGE_SIZE,
  thoughtAlbumsQuery,
} from "../components/ThoughtEnrichment.queries.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/music")({
  loader: db.loader({
    query: () => thoughtAlbumsQuery({ limit: ENRICHMENT_PAGE_SIZE }),
  }),
  component: AlbumsEnrichmentView,
});
