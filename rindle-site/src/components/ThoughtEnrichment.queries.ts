// Named, bounded windows for the structured capture lanes (projects, tasks, questions, events,
// locations, books, movies, albums, bookmarks). Anonymous readers read only `main`; admins merge
// `main` and attached `priv`.

import { z } from "zod";

import type {
  AlbumRow,
  BookRow,
  EventRow,
  LocationRow,
  ProjectRow,
  QuestionRow,
  TaskRow,
} from "../../shared/db-types.ts";
import {
  cmpAscId,
  cmpDescId,
  countGroupedByFk,
  queryGroupedByFk,
  queryMapByIds,
  queryMergedWindow,
} from "../db/sql-helpers.ts";
import { defineSqlQuery } from "../db/types.ts";

export const ENRICHMENT_PAGE_SIZE = 80;
export const ENRICHMENT_MAX_LIMIT = 1_000;

const windowArgs = z.object({
  limit: z.number().int().min(ENRICHMENT_PAGE_SIZE).max(ENRICHMENT_MAX_LIMIT),
});

export interface ThoughtSourceSummary {
  id: string;
  private: number;
}

export interface ProjectEnrichmentRow extends ProjectRow {
  taskCount: number;
  completedCount: number;
  source: ThoughtSourceSummary | null;
}

export interface TaskEnrichmentRow extends TaskRow {
  source: ThoughtSourceSummary | null;
  project: { id: string; title: string; status: string } | null;
}

export interface QuestionEnrichmentRow extends QuestionRow {
  source: ThoughtSourceSummary | null;
}

export interface EventEnrichmentRow extends EventRow {
  source: ThoughtSourceSummary | null;
}

export interface LocationEnrichmentRow extends LocationRow {
  source: ThoughtSourceSummary | null;
}

export interface BookEnrichmentRow extends BookRow {
  source: ThoughtSourceSummary | null;
}

export interface MediaMentionRow {
  id: string;
  thoughtId: string;
  description: string | null;
  createdAt: number;
}

export interface MovieEnrichmentRow {
  id: string;
  title: string;
  normalizedTitle: string;
  posterUrl: string | null;
  year: string | null;
  tmdbId: number | null;
  voteAverage: number | null;
  voteCount: number | null;
  metadataStatus: string;
  metadataProjectionVersion: string | null;
  createdAt: number;
  mentionCount: number;
  mentions: MediaMentionRow[];
}

export interface AlbumEnrichmentRow extends AlbumRow {
  mentionCount: number;
  mentions: MediaMentionRow[];
}

export interface BookmarkEnrichmentRow {
  id: string;
  url: string;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  siteName: string | null;
  metadataStatus: string;
  mentionCount: number;
}

export const thoughtProjectsQuery = defineSqlQuery({
  name: "thoughtProjects",
  tables: ["project", "task", "thought"],
  empty: [] as ProjectEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<ProjectRow>(
      runner,
      (s) =>
        `SELECT id, thoughtId, authorId, title, description, status, createdAt, archivedAt, private
         FROM ${s}.project
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [taskCounts, completedCounts, sources] = await Promise.all([
      countGroupedByFk(runner, "task", "projectId", ids),
      countGroupedByFk(runner, "task", "projectId", ids, { extraWhereSql: "completedAt IS NOT NULL" }),
      queryMapByIds<ThoughtSourceSummary>(runner, "thought", "id, private", rows.map((r) => r.thoughtId)),
    ]);
    return rows.map((r) => ({
      ...r,
      taskCount: taskCounts.get(r.id) ?? 0,
      completedCount: completedCounts.get(r.id) ?? 0,
      source: r.thoughtId ? (sources.get(r.thoughtId) ?? null) : null,
    }));
  },
});

export const thoughtTasksQuery = defineSqlQuery({
  name: "thoughtTasks",
  tables: ["task", "thought", "project"],
  empty: [] as TaskEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<TaskRow>(
      runner,
      (s) =>
        `SELECT id, thoughtId, projectId, title, description, createdAt, completedAt, deprioritizedAt, position, private
         FROM ${s}.task
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const [sources, projects] = await Promise.all([
      queryMapByIds<ThoughtSourceSummary>(runner, "thought", "id, private", rows.map((r) => r.thoughtId)),
      queryMapByIds<{ id: string; title: string; status: string }>(
        runner,
        "project",
        "id, title, status",
        rows.map((r) => r.projectId),
      ),
    ]);
    return rows.map((r) => ({
      ...r,
      source: r.thoughtId ? (sources.get(r.thoughtId) ?? null) : null,
      project: r.projectId ? (projects.get(r.projectId) ?? null) : null,
    }));
  },
});

export const thoughtQuestionsQuery = defineSqlQuery({
  name: "thoughtQuestions",
  tables: ["question", "thought"],
  empty: [] as QuestionEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<QuestionRow>(
      runner,
      (s) =>
        `SELECT id, thoughtId, title, description, createdAt, answeredAt
         FROM ${s}.question
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const sources = await queryMapByIds<ThoughtSourceSummary>(
      runner,
      "thought",
      "id, private",
      rows.map((r) => r.thoughtId),
    );
    return rows.map((r) => ({
      ...r,
      source: sources.get(r.thoughtId) ?? null,
    }));
  },
});

export const thoughtEventsQuery = defineSqlQuery({
  name: "thoughtEvents",
  tables: ["event", "thought"],
  empty: [] as EventEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<EventRow>(
      runner,
      (s) =>
        `SELECT id, thoughtId, title, description, dateText, dateEpoch, createdAt
         FROM ${s}.event
         ORDER BY dateEpoch ASC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpAscId((r) => r.dateEpoch),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const sources = await queryMapByIds<ThoughtSourceSummary>(
      runner,
      "thought",
      "id, private",
      rows.map((r) => r.thoughtId),
    );
    return rows.map((r) => ({
      ...r,
      source: sources.get(r.thoughtId) ?? null,
    }));
  },
});

export const thoughtLocationsQuery = defineSqlQuery({
  name: "thoughtLocations",
  tables: ["location", "thought"],
  empty: [] as LocationEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<LocationRow>(
      runner,
      (s) =>
        `SELECT id, thoughtId, title, description, latitude, longitude, resolvedName,
                sourceRevision, resolutionRevision, resolutionStatus, createdAt
         FROM ${s}.location
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const sources = await queryMapByIds<ThoughtSourceSummary>(
      runner,
      "thought",
      "id, private",
      rows.map((r) => r.thoughtId),
    );
    return rows.map((r) => ({
      ...r,
      source: sources.get(r.thoughtId) ?? null,
    }));
  },
});

export const thoughtBooksQuery = defineSqlQuery({
  name: "thoughtBooks",
  tables: ["book", "thought"],
  empty: [] as BookEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<BookRow>(
      runner,
      (s) =>
        `SELECT id, thoughtId, title, description, coverUrl, author, year, openLibraryKey,
                metadataStatus, metadataProjectionVersion, createdAt
         FROM ${s}.book
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const sources = await queryMapByIds<ThoughtSourceSummary>(
      runner,
      "thought",
      "id, private",
      rows.map((r) => r.thoughtId),
    );
    return rows.map((r) => ({
      ...r,
      source: sources.get(r.thoughtId) ?? null,
    }));
  },
});

type RawMovieRow = Omit<MovieEnrichmentRow, "mentionCount" | "mentions">;

export const thoughtMoviesQuery = defineSqlQuery({
  name: "thoughtMovies",
  tables: ["movie", "thoughtMovie", "thought"],
  empty: [] as MovieEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<RawMovieRow>(
      runner,
      (s) =>
        `SELECT id, title, normalizedTitle, posterUrl, year, tmdbId, voteAverage, voteCount,
                metadataStatus, metadataProjectionVersion, createdAt
         FROM ${s}.movie
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [counts, mentions] = await Promise.all([
      countGroupedByFk(runner, "thoughtMovie", "movieId", ids),
      queryGroupedByFk<MediaMentionRow & { movieId: string }>(
        runner,
        "thoughtMovie",
        "movieId",
        "id, movieId, thoughtId, description, createdAt",
        ids,
        {
          orderBySql: "createdAt ASC, id ASC",
          compare: cmpAscId((r) => r.createdAt),
          perParentLimit: 20,
        },
      ),
    ]);
    const out: MovieEnrichmentRow[] = [];
    for (const r of rows) {
      const mentionCount = counts.get(r.id) ?? 0;
      if (!runner.admin && mentionCount === 0) continue;
      out.push({
        ...r,
        mentionCount,
        mentions: (mentions.get(r.id) ?? []).map(({ id, thoughtId, description, createdAt }) => ({
          id,
          thoughtId,
          description,
          createdAt,
        })),
      });
    }
    return out;
  },
});

export const thoughtAlbumsQuery = defineSqlQuery({
  name: "thoughtAlbums",
  tables: ["album", "thoughtAlbum", "thought"],
  empty: [] as AlbumEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<AlbumRow>(
      runner,
      (s) =>
        `SELECT id, title, normalizedTitle, artist, year, coverUrl, itunesId, genre,
                metadataStatus, metadataProjectionVersion, createdAt
         FROM ${s}.album
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [counts, mentions] = await Promise.all([
      countGroupedByFk(runner, "thoughtAlbum", "albumId", ids),
      queryGroupedByFk<MediaMentionRow & { albumId: string }>(
        runner,
        "thoughtAlbum",
        "albumId",
        "id, albumId, thoughtId, description, createdAt",
        ids,
        {
          orderBySql: "createdAt ASC, id ASC",
          compare: cmpAscId((r) => r.createdAt),
          perParentLimit: 20,
        },
      ),
    ]);
    const out: AlbumEnrichmentRow[] = [];
    for (const r of rows) {
      const mentionCount = counts.get(r.id) ?? 0;
      if (!runner.admin && mentionCount === 0) continue;
      out.push({
        ...r,
        mentionCount,
        mentions: (mentions.get(r.id) ?? []).map(({ id, thoughtId, description, createdAt }) => ({
          id,
          thoughtId,
          description,
          createdAt,
        })),
      });
    }
    return out;
  },
});

type RawBookmarkRow = Omit<BookmarkEnrichmentRow, "mentionCount">;

export const thoughtBookmarksQuery = defineSqlQuery({
  name: "thoughtBookmarks",
  tables: ["bookmark", "thoughtBookmark", "thought"],
  empty: [] as BookmarkEnrichmentRow[],
  parseArgs: (raw) => windowArgs.parse(raw),
  run: async (runner, { limit }) => {
    const rows = await queryMergedWindow<RawBookmarkRow & { createdAt: number }>(
      runner,
      (s) =>
        `SELECT id, url, title, description, imageUrl, siteName, metadataStatus, createdAt
         FROM ${s}.bookmark
         ORDER BY createdAt DESC, id ASC
         LIMIT ?`,
      [limit + 1],
      cmpDescId((r) => r.createdAt),
      limit + 1,
    );
    if (rows.length === 0) return [];
    const counts = await countGroupedByFk(runner, "thoughtBookmark", "bookmarkId", rows.map((r) => r.id));
    const out: BookmarkEnrichmentRow[] = [];
    for (const r of rows) {
      const mentionCount = counts.get(r.id) ?? 0;
      if (!runner.admin && mentionCount === 0) continue;
      out.push({
        id: r.id,
        url: r.url,
        title: r.title,
        description: r.description,
        imageUrl: r.imageUrl,
        siteName: r.siteName,
        metadataStatus: r.metadataStatus,
        mentionCount,
      });
    }
    return out;
  },
});

export const thoughtEnrichmentQueries = [
  thoughtProjectsQuery,
  thoughtTasksQuery,
  thoughtQuestionsQuery,
  thoughtEventsQuery,
  thoughtLocationsQuery,
  thoughtBooksQuery,
  thoughtMoviesQuery,
  thoughtAlbumsQuery,
  thoughtBookmarksQuery,
] as const;
