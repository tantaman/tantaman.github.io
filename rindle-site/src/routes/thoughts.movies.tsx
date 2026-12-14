import { createFileRoute } from "@tanstack/react-router";

import { MoviesEnrichmentView } from "../components/ThoughtEnrichmentViews.tsx";
import {
  ENRICHMENT_PAGE_SIZE,
  thoughtMoviesQuery,
} from "../components/ThoughtEnrichment.queries.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/movies")({
  loader: db.loader({
    query: () => thoughtMoviesQuery({ limit: ENRICHMENT_PAGE_SIZE }),
  }),
  component: MoviesEnrichmentView,
});
