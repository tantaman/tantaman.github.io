// Authoring projection for the blog post editor. Returns empty/null when not signed in as admin.

import { z } from "zod";

import { defineSqlQuery } from "../db/types.ts";

export interface PostEditorRow {
  id: string;
  title: string;
  date: string;
  description: string | null;
  thesis: string | null;
  tags: string;
  concern: string;
  form: string | null;
  kind: string | null;
  image: string | null;
  body: string;
  cardImage: string | null;
  pinned: number;
  color: string | null;
  contentRevision: string | null;
  colorRevision: string | null;
  colorProjectionVersion: string | null;
  colorStatus: string | null;
}

export interface PostEditorFacetOptionRow {
  facet: string;
  value: string;
}

export interface PostEditorMetadataOptionRow {
  form: string | null;
  kind: string | null;
}

const editorSlugArgs = z.string().max(200);

export const postEditorQuery = defineSqlQuery({
  name: "postEditor",
  tables: ["post", "postBody"],
  empty: null as PostEditorRow | null,
  parseArgs: (raw) => editorSlugArgs.parse(raw),
  run: async (runner, slug) => {
    if (!runner.admin || !slug) return null;
    const meta = await runner.queryOne<Omit<PostEditorRow, "body">>(
      `SELECT id, title, date, description, thesis, tags, concern,
              form, kind, image, cardImage, pinned,
              color, contentRevision, colorRevision, colorProjectionVersion, colorStatus
       FROM main.post
       WHERE id = ?
       LIMIT 1`,
      [slug],
    );
    if (!meta) return null;
    const body = await runner.queryOne<{ body: string }>(
      `SELECT body FROM main.postBody WHERE id = ? LIMIT 1`,
      [slug],
    );
    return { ...meta, body: body?.body ?? "" };
  },
});

export const postEditorFacetOptionsQuery = defineSqlQuery({
  name: "postEditorFacetOptions",
  tables: ["postFacet"],
  empty: [] as PostEditorFacetOptionRow[],
  parseArgs: (raw) => z.object({}).parse(raw),
  run: (runner) => {
    if (!runner.admin) return Promise.resolve([]);
    return runner.query<PostEditorFacetOptionRow>(
      `SELECT facet, value
       FROM main.postFacet
       ORDER BY facet ASC, value ASC, id ASC
       LIMIT 2000`,
    );
  },
});

export const postEditorMetadataOptionsQuery = defineSqlQuery({
  name: "postEditorMetadataOptions",
  tables: ["post"],
  empty: [] as PostEditorMetadataOptionRow[],
  parseArgs: (raw) => z.object({}).parse(raw),
  run: (runner) => {
    if (!runner.admin) return Promise.resolve([]);
    return runner.query<PostEditorMetadataOptionRow>(
      `SELECT form, kind
       FROM main.post
       ORDER BY id ASC
       LIMIT 1000`,
    );
  },
});
