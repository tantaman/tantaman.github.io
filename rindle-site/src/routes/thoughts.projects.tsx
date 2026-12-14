import { createFileRoute } from "@tanstack/react-router";

import { ProjectsEnrichmentView } from "../components/ThoughtEnrichmentViews.tsx";
import {
  ENRICHMENT_PAGE_SIZE,
  thoughtProjectsQuery,
} from "../components/ThoughtEnrichment.queries.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/projects")({
  loader: db.loader({
    query: () => thoughtProjectsQuery({ limit: ENRICHMENT_PAGE_SIZE }),
  }),
  component: ProjectsEnrichmentView,
});
