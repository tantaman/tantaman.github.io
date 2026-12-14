import { createFileRoute } from "@tanstack/react-router";

import { QuestionsEnrichmentView } from "../components/ThoughtEnrichmentViews.tsx";
import {
  ENRICHMENT_PAGE_SIZE,
  thoughtQuestionsQuery,
} from "../components/ThoughtEnrichment.queries.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/questions")({
  loader: db.loader({
    query: () => thoughtQuestionsQuery({ limit: ENRICHMENT_PAGE_SIZE }),
  }),
  component: QuestionsEnrichmentView,
});
