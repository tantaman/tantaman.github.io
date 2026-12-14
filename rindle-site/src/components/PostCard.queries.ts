// Co-located with the post card on the blog index. React-free, shared by the browser Web Worker
// and SSR loaders.
//
// Selects only lightweight card columns from `main.post` (never joining `main.postBody`), so
// rendering the homepage reads only a few B+Tree pages.

import { z } from "zod";

import { defineSqlQuery } from "../db/types.ts";

export interface PostCardRow {
  id: string;
  title: string;
  date: string;
  publishedAt: number;
  description: string | null;
  thesis: string | null;
  tags: string;
  concern: string;
  author: string;
  form: string | null;
  kind: string | null;
  cardImage: string | null;
  color: string | null;
  pinned: number;
  readingMinutes: number | null;
}

export type PostCardRef = PostCardRow;

export const POSTS_PAGE_SIZE = 50;
export const POSTS_MAX_LIMIT = 1_000;
export const FEATURED_POSTS_COUNT = 3;

const CARD_COLUMNS =
  "id, title, date, publishedAt, description, thesis, tags, concern, author, form, kind, cardImage, color, pinned, readingMinutes";

const postsArgs = z.object({
  limit: z.number().int().min(POSTS_PAGE_SIZE).max(POSTS_MAX_LIMIT),
});

/** Newest-first posts (`pinned` desc, `publishedAt` desc, `id` asc) in a bounded window with one lookahead row. */
export const postsQuery = defineSqlQuery({
  name: "posts",
  tables: ["post"],
  empty: [] as PostCardRow[],
  parseArgs: (raw) => postsArgs.parse(raw),
  run: (runner, { limit }) =>
    runner.query<PostCardRow>(
      `SELECT ${CARD_COLUMNS}
       FROM main.post
       ORDER BY pinned DESC, publishedAt DESC, id ASC
       LIMIT ?`,
      [limit + 1],
    ),
});

const featuredPostsArgs = z.object({});

/** The three newest non-pinned posts for the full-width featured strip. */
export const featuredPostsQuery = defineSqlQuery({
  name: "featuredPosts",
  tables: ["post"],
  empty: [] as PostCardRow[],
  parseArgs: (raw) => featuredPostsArgs.parse(raw),
  run: (runner) =>
    runner.query<PostCardRow>(
      `SELECT ${CARD_COLUMNS}
       FROM main.post
       WHERE pinned = 0
       ORDER BY publishedAt DESC, id ASC
       LIMIT ?`,
      [FEATURED_POSTS_COUNT],
    ),
});
