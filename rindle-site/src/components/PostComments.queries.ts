// Named, React-free post discussion window. Oldest-first flat rows assembled into a reply tree by the UI.

import { z } from "zod";

import { countGroupedByFk } from "../db/sql-helpers.ts";
import { defineSqlQuery } from "../db/types.ts";

export const POST_COMMENTS_PAGE_SIZE = 100;
export const POST_COMMENTS_MAX_LIMIT = 2_000;

export interface PostCommentRow {
  id: string;
  postId: string;
  authorId: string;
  authorName: string;
  parentId: string | null;
  body: string;
  createdAt: number;
  deletedAt: number | null;
  replyCount: number;
}

type RawPostComment = Omit<PostCommentRow, "replyCount">;

const postCommentsArgs = z.object({
  postId: z
    .string()
    .min(1)
    .max(200)
    .refine((value) => value === value.trim(), "Post id must not have surrounding whitespace."),
  limit: z.number().int().min(POST_COMMENTS_PAGE_SIZE).max(POST_COMMENTS_MAX_LIMIT),
});

export const postCommentsQuery = defineSqlQuery({
  name: "postComments",
  tables: ["postComment"],
  empty: [] as PostCommentRow[],
  parseArgs: (raw) => postCommentsArgs.parse(raw),
  run: async (runner, { postId, limit }) => {
    const rows = await runner.query<RawPostComment>(
      `SELECT id, postId, authorId, authorName, parentId, body, createdAt, deletedAt
       FROM main.postComment
       WHERE postId = ?
       ORDER BY createdAt ASC, id ASC
       LIMIT ?`,
      [postId, limit + 1],
    );
    if (rows.length === 0) return [];
    const counts = await countGroupedByFk(
      runner,
      "postComment",
      "parentId",
      rows.map((r) => r.id),
      { includePriv: false },
    );
    return rows.map((r) => ({ ...r, replyCount: counts.get(r.id) ?? 0 }));
  },
});
