// Co-located with the post-detail view. Joins `main.post` with vertically partitioned `main.postBody`
// on demand by slug so index listings never load rendered article HTML.

import { z } from "zod";

import { defineSqlQuery } from "../db/types.ts";

export interface PostDetailRow {
  id: string;
  title: string;
  date: string;
  publishedAt: number;
  description: string | null;
  tags: string;
  concern: string;
  author: string;
  form: string | null;
  kind: string | null;
  html: string;
}

export type PostDetailRef = PostDetailRow;

const slugArgs = z.string().max(200);

/** A single post resolved by slug, with its pre-rendered HTML body. */
export const postQuery = defineSqlQuery({
  name: "post",
  tables: ["post", "postBody"],
  empty: null as PostDetailRow | null,
  parseArgs: (raw) => slugArgs.parse(raw),
  run: (runner, slug) =>
    runner.queryOne<PostDetailRow>(
      `SELECT p.id, p.title, p.date, p.publishedAt, p.description, p.tags, p.concern,
              p.author, p.form, p.kind, COALESCE(b.html, '') AS html
       FROM main.post p
       LEFT JOIN main.postBody b ON b.id = p.id
       WHERE p.id = ?
       LIMIT 1`,
      [slug],
    ),
});
