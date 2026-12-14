// Shared polymorphic target hydrator for `framingNode` items.
// Instead of fanning 13 subqueries across every node, inspects which `itemType` values are
// actually present in the framing and runs only the needed batched `IN (...)` lookups across
// `main` (and `priv` when `runner.admin` is true).

import type { FramingNode } from "../../shared/db-types.ts";
import { countGroupedByFk, queryGroupedByFk, queryMapByIds } from "../db/sql-helpers.ts";
import type { SqlRunner } from "../db/types.ts";

export interface ItemThoughtAttachment {
  id: string;
  storageKey: string;
  mediaType: string;
  fileName: string;
  position: number;
}

export interface ItemThoughtTarget {
  id: string;
  body: string;
  createdAt: number;
  color: string | null;
  private: number;
  replyCount: number;
  linkCount: number;
  backlinkCount: number;
  attachments: ItemThoughtAttachment[];
}

export interface ItemPostTarget {
  id: string;
  title: string;
  date: string;
  description: string | null;
  tags: string;
  color: string | null;
}

export interface ItemPasteTarget {
  id: string;
  title: string | null;
  excerpt: string;
  language: string;
  createdAt: number;
  shared: number;
}

export interface ItemNestedFramingTarget {
  id: string;
  name: string;
  private: number;
  updatedAt: number;
}

export interface ItemProjectTarget {
  id: string;
  title: string;
  description: string | null;
  status: string;
  private: number;
  createdAt: number;
}

export interface ItemTaskTarget {
  id: string;
  title: string;
  description: string | null;
  completedAt: number | null;
  deprioritizedAt: number | null;
  private: number;
  createdAt: number;
}

export interface ItemQuestionTarget {
  id: string;
  title: string;
  description: string | null;
  answeredAt: number | null;
  createdAt: number;
}

export interface ItemEventTarget {
  id: string;
  title: string;
  description: string | null;
  dateText: string;
  dateEpoch: number;
  createdAt: number;
}

export interface ItemLocationTarget {
  id: string;
  title: string;
  description: string | null;
  latitude: number | null;
  longitude: number | null;
  resolvedName: string | null;
  resolutionStatus: string;
}

export interface ItemBookTarget {
  id: string;
  title: string;
  description: string | null;
  author: string | null;
  year: string | null;
  coverUrl: string | null;
  openLibraryKey: string | null;
  metadataStatus: string;
}

export interface ItemMovieTarget {
  id: string;
  title: string;
  posterUrl: string | null;
  year: string | null;
  voteAverage: number | null;
  tmdbId: number | null;
  metadataStatus: string;
}

export interface ItemAlbumTarget {
  id: string;
  title: string;
  artist: string | null;
  year: string | null;
  genre: string | null;
  coverUrl: string | null;
  itunesId: number | null;
  metadataStatus: string;
}

export interface ItemBookmarkTarget {
  id: string;
  url: string;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  siteName: string | null;
  metadataStatus: string;
}

export interface FramingNodeWithTargets extends FramingNode {
  thought: ItemThoughtTarget | null;
  post: ItemPostTarget | null;
  paste: ItemPasteTarget | null;
  nestedFraming: ItemNestedFramingTarget | null;
  project: ItemProjectTarget | null;
  task: ItemTaskTarget | null;
  question: ItemQuestionTarget | null;
  event: ItemEventTarget | null;
  location: ItemLocationTarget | null;
  book: ItemBookTarget | null;
  movie: ItemMovieTarget | null;
  album: ItemAlbumTarget | null;
  bookmark: ItemBookmarkTarget | null;
}

/**
 * Hydrate the polymorphic target for each `framingNode` row.
 * Public readers only query `main` (which holds exclusively public targets);
 * admins query both `main` and `priv`.
 */
export async function hydrateFramingNodes(
  runner: SqlRunner,
  nodes: readonly FramingNode[],
): Promise<FramingNodeWithTargets[]> {
  if (nodes.length === 0) return [];

  const idsByType = new Map<string, string[]>();
  for (const n of nodes) {
    let list = idsByType.get(n.itemType);
    if (!list) {
      list = [];
      idsByType.set(n.itemType, list);
    }
    list.push(n.itemId);
  }

  const getIds = (kind: string) => idsByType.get(kind) ?? [];

  const thoughtIds = getIds("thought");
  const postIds = getIds("post");
  const pasteIds = getIds("paste");
  const framingIds = getIds("framing");
  const projectIds = getIds("project");
  const taskIds = getIds("task");
  const questionIds = getIds("question");
  const eventIds = getIds("event");
  const locationIds = getIds("location");
  const bookIds = getIds("book");
  const movieIds = getIds("movie");
  const albumIds = getIds("album");
  const bookmarkIds = getIds("bookmark");

  type RawThought = Omit<ItemThoughtTarget, "replyCount" | "linkCount" | "backlinkCount" | "attachments">;

  const [
    rawThoughts,
    thoughtReplyCounts,
    thoughtLinkCounts,
    thoughtBacklinkCounts,
    thoughtAttachments,
    posts,
    pastes,
    nestedFramings,
    projects,
    tasks,
    questions,
    events,
    locations,
    books,
    movies,
    albums,
    bookmarks,
  ] = await Promise.all([
    queryMapByIds<RawThought>(runner, "thought", "id, body, createdAt, color, private", thoughtIds),
    countGroupedByFk(runner, "thought", "parentId", thoughtIds),
    countGroupedByFk(runner, "thoughtEdge", "sourceId", thoughtIds, { extraWhereSql: "kind = 'link'" }),
    countGroupedByFk(runner, "thoughtEdge", "targetId", thoughtIds, { extraWhereSql: "kind = 'link'" }),
    queryGroupedByFk<ItemThoughtAttachment & { thoughtId: string }>(
      runner,
      "thoughtAttachment",
      "thoughtId",
      "id, thoughtId, storageKey, mediaType, fileName, position",
      thoughtIds,
      {
        orderBySql: "position ASC, id ASC",
        compare: (a, b) => (a.position !== b.position ? a.position - b.position : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        perParentLimit: 4,
      },
    ),
    queryMapByIds<ItemPostTarget>(runner, "post", "id, title, date, description, tags, color", postIds, false),
    queryMapByIds<ItemPasteTarget>(runner, "paste", "id, title, excerpt, language, createdAt, shared", pasteIds),
    queryMapByIds<ItemNestedFramingTarget>(runner, "framing", "id, name, private, updatedAt", framingIds),
    queryMapByIds<ItemProjectTarget>(runner, "project", "id, title, description, status, private, createdAt", projectIds),
    queryMapByIds<ItemTaskTarget>(
      runner,
      "task",
      "id, title, description, completedAt, deprioritizedAt, private, createdAt",
      taskIds,
    ),
    queryMapByIds<ItemQuestionTarget>(runner, "question", "id, title, description, answeredAt, createdAt", questionIds),
    queryMapByIds<ItemEventTarget>(runner, "event", "id, title, description, dateText, dateEpoch, createdAt", eventIds),
    queryMapByIds<ItemLocationTarget>(
      runner,
      "location",
      "id, title, description, latitude, longitude, resolvedName, resolutionStatus",
      locationIds,
    ),
    queryMapByIds<ItemBookTarget>(
      runner,
      "book",
      "id, title, description, author, year, coverUrl, openLibraryKey, metadataStatus",
      bookIds,
    ),
    queryMapByIds<ItemMovieTarget>(
      runner,
      "movie",
      "id, title, posterUrl, year, voteAverage, tmdbId, metadataStatus",
      movieIds,
    ),
    queryMapByIds<ItemAlbumTarget>(
      runner,
      "album",
      "id, title, artist, year, genre, coverUrl, itunesId, metadataStatus",
      albumIds,
    ),
    queryMapByIds<ItemBookmarkTarget>(
      runner,
      "bookmark",
      "id, url, title, description, imageUrl, siteName, metadataStatus",
      bookmarkIds,
    ),
  ]);

  const thoughts = new Map<string, ItemThoughtTarget>();
  for (const [id, t] of rawThoughts) {
    thoughts.set(id, {
      ...t,
      replyCount: thoughtReplyCounts.get(id) ?? 0,
      linkCount: thoughtLinkCounts.get(id) ?? 0,
      backlinkCount: thoughtBacklinkCounts.get(id) ?? 0,
      attachments: (thoughtAttachments.get(id) ?? []).map(({ id: aId, storageKey, mediaType, fileName, position }) => ({
        id: aId,
        storageKey,
        mediaType,
        fileName,
        position,
      })),
    });
  }

  return nodes.map((n) => ({
    ...n,
    thought: n.itemType === "thought" ? (thoughts.get(n.itemId) ?? null) : null,
    post: n.itemType === "post" ? (posts.get(n.itemId) ?? null) : null,
    paste: n.itemType === "paste" ? (pastes.get(n.itemId) ?? null) : null,
    nestedFraming: n.itemType === "framing" ? (nestedFramings.get(n.itemId) ?? null) : null,
    project: n.itemType === "project" ? (projects.get(n.itemId) ?? null) : null,
    task: n.itemType === "task" ? (tasks.get(n.itemId) ?? null) : null,
    question: n.itemType === "question" ? (questions.get(n.itemId) ?? null) : null,
    event: n.itemType === "event" ? (events.get(n.itemId) ?? null) : null,
    location: n.itemType === "location" ? (locations.get(n.itemId) ?? null) : null,
    book: n.itemType === "book" ? (books.get(n.itemId) ?? null) : null,
    movie: n.itemType === "movie" ? (movies.get(n.itemId) ?? null) : null,
    album: n.itemType === "album" ? (albums.get(n.itemId) ?? null) : null,
    bookmark: n.itemType === "bookmark" ? (bookmarks.get(n.itemId) ?? null) : null,
  }));
}
