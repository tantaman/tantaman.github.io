import { createFileRoute } from "@tanstack/react-router";

import { EventsEnrichmentView } from "../components/ThoughtEnrichmentViews.tsx";
import {
  ENRICHMENT_PAGE_SIZE,
  thoughtEventsQuery,
} from "../components/ThoughtEnrichment.queries.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/events")({
  loader: db.loader({
    query: () => thoughtEventsQuery({ limit: ENRICHMENT_PAGE_SIZE }),
  }),
  component: EventsEnrichmentView,
});
