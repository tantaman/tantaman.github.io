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
  run: async (runner, slug) => {
    const meta = await runner.queryOne<Omit<PostDetailRow, "html">>(
      `SELECT id, title, date, publishedAt, description, tags, concern, author, form, kind
       FROM main.post
       WHERE id = ?
       LIMIT 1`,
      [slug],
    );
    if (!meta) return null;
    const body = await runner.queryOne<{ html: string }>(
      `SELECT html FROM main.postBody WHERE id = ? LIMIT 1`,
      [slug],
    );
    return { ...meta, html: body?.html ?? "" };
  },
});
