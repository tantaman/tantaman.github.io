import { createFileRoute } from "@tanstack/react-router";

import { BooksEnrichmentView } from "../components/ThoughtEnrichmentViews.tsx";
import {
  ENRICHMENT_PAGE_SIZE,
  thoughtBooksQuery,
} from "../components/ThoughtEnrichment.queries.ts";
import { db } from "../db/tanstack.ts";

export const Route = createFileRoute("/thoughts/books")({
  loader: db.loader({
    query: () => thoughtBooksQuery({ limit: ENRICHMENT_PAGE_SIZE }),
  }),
  component: BooksEnrichmentView,
});
