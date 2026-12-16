// Authoritative Cloudflare Worker / Node mutation runner for all 30 write operations.
// Replaces Rindle's optimistic mutator replay + `server/app-api.ts`.
//
// Every mutation:
//   1. Verifies authentication & authorization (`requireAccount` for comments, `requirePublisher`
//      for authoring/curation).
//   2. Validates untrusted wire args via the shared Zod schemas (`shared/mutation-schemas.ts`).
//   3. Executes parameterized SQL inside `withServerWrite` against `main` (`public`) and/or `priv`
//      (`private`) with automatic HTTP 412 CAS conflict retry.
//   4. Maintains vertically partitioned body tables (`postBody`, `pasteBody`) and `searchDocument`
//      (indexed natively via sqlite-mvcc FTS/BM25 and IVF vector indexes).
//   5. Performs cross-DB visibility moves (public <-> private) as two crash-safe single-DB
//      transactions (insert destination -> delete source).
//   6. Schedules post-commit side effects (`cleanupPasteFiles`, `scheduleThoughtEnrichments`,
//      `scheduleMovieEnrichment`).
//   7. Returns base64-encoded 4 KiB `meta/head` bytes + real R2 ETag for each mutated DB so the
//      browser applies instant zero-GET read-your-own-writes via `sqlite3_mvcc_apply_remote_head`.

import { canPublish, commentAuthorName, type Identity } from "../shared/auth.ts";
import { ITEM_KIND_PROFILES } from "../shared/item-kinds.ts";
import {
  mutationSchemas,
  type MutationArgsMap,
  type MutationName,
} from "../shared/mutation-schemas.ts";
import {
  buildPasteSearchDoc,
  buildPostSearchDoc,
  buildThoughtSearchDoc,
  searchDocId,
  type SearchDocumentInput,
  type SearchItemKind,
} from "../shared/search-docs.ts";
import type { MvccDatabase, PublishedHead, SqlRow, SqlValue } from "../src/db/mvcc-driver.ts";
import type { EncodedRemoteHead, MutateResponsePayload } from "../src/db/types.ts";
import { createServerSql, withServerWrite } from "./db/server-db.ts";
import { scheduleSearchEmbedding } from "./embeddings.ts";
import { cleanupPasteFiles } from "./paste-file-cleanup.ts";
import {
  scheduleMovieEnrichment,
  scheduleThoughtEnrichments,
  type ThoughtEnrichmentConfig,
} from "./thought-enrichment.ts";

export type User = Identity | undefined;

export function httpError(status: number, message: string): Error {
  const err = new Error(message);
  Object.assign(err, { status });
  return err;
}

export function httpErrorOf(err: unknown): { status: number; message: string } {
  const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
  if (typeof status === "number") {
    return { status, message: String(err instanceof Error ? err.message : err) };
  }
  // Zod validation errors surface as HTTP 400
  if (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "ZodError") {
    const issues = (err as { issues?: Array<{ message?: string }> }).issues;
    return { status: 400, message: issues?.[0]?.message || "Invalid mutation arguments." };
  }
  return { status: 500, message: String(err instanceof Error ? err.message : err) };
}

export function requirePublisher(user: User): asserts user is Identity {
  if (canPublish(user)) return;
  throw httpError(403, "Only an administrator can manage site content.");
}

export function requireAccount(user: User): asserts user is Identity {
  if (user) return;
  throw httpError(401, "Sign in to comment.");
}

type Schema = "main" | "priv";

interface TxHandle {
  query<R extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<R[]>;
  queryOne<R extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<R | null>;
  exec(sql: string, params?: readonly SqlValue[]): Promise<number>;
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function encodePublishedHeads(
  heads: readonly PublishedHead[],
  includePrivate: boolean,
): MutateResponsePayload["heads"] {
  const out: MutateResponsePayload["heads"] = {};
  for (const h of heads) {
    if (h.schema === "priv" && !includePrivate) continue;
    const encoded: EncodedRemoteHead = { dataB64: encodeBase64(h.data), etag: h.etag };
    if (h.schema === "main") out.public = encoded;
    else if (h.schema === "priv") out.private = encoded;
  }
  return out;
}

function resolveEnrichmentConfig(): ThoughtEnrichmentConfig {
  const mapboxToken = process.env.MAPBOX_TOKEN?.trim();
  const tmdbApiKey = process.env.TMDB_API_KEY?.trim();
  return {
    ...(mapboxToken ? { mapboxToken } : {}),
    ...(tmdbApiKey ? { tmdbApiKey } : {}),
  };
}

async function upsertSearchDocument(
  tx: TxHandle,
  schema: Schema,
  doc: SearchDocumentInput,
  embedding: Uint8Array | null = null,
): Promise<void> {
  const existing = await tx.queryOne<{ docId: number }>(
    `SELECT docId FROM ${schema}.searchDocument WHERE id = ?`,
    [doc.id],
  );
  if (existing) {
    await tx.exec(
      `UPDATE ${schema}.searchDocument
       SET itemKind = ?, itemId = ?, title = ?, meta = ?, body = ?, rank = ?, contentRevision = ?, embedding = ?
       WHERE docId = ?`,
      [
        doc.itemKind,
        doc.itemId,
        doc.title,
        doc.meta,
        doc.body,
        doc.rank,
        doc.contentRevision,
        embedding,
        existing.docId,
      ],
    );
    await tx.exec(
      `INSERT OR REPLACE INTO ${schema}.searchMeta
       (docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        existing.docId,
        doc.id,
        doc.itemKind,
        doc.itemId,
        doc.title,
        doc.subtitle,
        doc.date,
        doc.rank,
        doc.color,
        doc.language,
        doc.snippetFallback,
      ],
    );
    return;
  }

  const nextRow = await tx.queryOne<{ nextId: number }>(
    `SELECT COALESCE(MAX(docId), 0) + 1 AS nextId FROM ${schema}.searchDocument`,
  );
  const docId = Number(nextRow?.nextId ?? 1);
  await tx.exec(
    `INSERT INTO ${schema}.searchDocument
     (docId, id, itemKind, itemId, title, meta, body, rank, contentRevision, embedding)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      docId,
      doc.id,
      doc.itemKind,
      doc.itemId,
      doc.title,
      doc.meta,
      doc.body,
      doc.rank,
      doc.contentRevision,
      embedding,
    ],
  );
  await tx.exec(
    `INSERT OR REPLACE INTO ${schema}.searchMeta
     (docId, id, itemKind, itemId, title, subtitle, date, timestamp, color, language, snippetFallback)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      docId,
      doc.id,
      doc.itemKind,
      doc.itemId,
      doc.title,
      doc.subtitle,
      doc.date,
      doc.rank,
      doc.color,
      doc.language,
      doc.snippetFallback,
    ],
  );
}

async function deleteSearchDocument(
  tx: TxHandle,
  schema: Schema,
  itemKind: SearchItemKind,
  itemId: string,
): Promise<void> {
  const id = searchDocId(itemKind, itemId);
  await tx.exec(`DELETE FROM ${schema}.searchDocument WHERE id = ?`, [id]);
  await tx.exec(`DELETE FROM ${schema}.searchMeta WHERE id = ?`, [id]);
}

async function readExistingSearchEmbedding(
  db: MvccDatabase,
  schema: Schema,
  itemKind: SearchItemKind,
  itemId: string,
): Promise<Uint8Array | null> {
  const row = await db.queryOne<{ embedding: Uint8Array | null }>(
    `SELECT embedding FROM ${schema}.searchDocument WHERE id = ?`,
    [searchDocId(itemKind, itemId)],
  );
  return row?.embedding instanceof Uint8Array ? row.embedding : null;
}

async function locateRow<T extends object = SqlRow>(
  db: MvccDatabase,
  table: string,
  id: string,
): Promise<{ schema: Schema; row: T } | null> {
  const pub = await db.queryOne<T>(`SELECT * FROM main."${table}" WHERE id = ?`, [id]);
  if (pub) return { schema: "main", row: pub };
  const priv = await db.queryOne<T>(`SELECT * FROM priv."${table}" WHERE id = ?`, [id]);
  if (priv) return { schema: "priv", row: priv };
  return null;
}

async function insertRowObject(
  tx: TxHandle,
  schema: Schema,
  table: string,
  row: Record<string, SqlValue>,
  mode: "INSERT" | "INSERT OR REPLACE" | "INSERT OR IGNORE" = "INSERT OR REPLACE",
): Promise<void> {
  const cols = Object.keys(row);
  const colList = cols.map((c) => `"${c}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const vals = cols.map((c) => (row[c] === undefined ? null : row[c]));
  await tx.exec(`${mode} INTO ${schema}."${table}" (${colList}) VALUES (${placeholders})`, vals);
}

/** Merge published heads across multiple transactions (keeping the newest head per schema). */
function mergeHeads(all: PublishedHead[], next: PublishedHead[]): void {
  for (const h of next) {
    const idx = all.findIndex((x) => x.schema === h.schema);
    if (idx >= 0) all[idx] = h;
    else all.push(h);
  }
}

async function retirePasteFileIfUnused(
  tx: TxHandle,
  targetSchema: Schema,
  storageKey: string,
): Promise<void> {
  const otherSchema: Schema = targetSchema === "main" ? "priv" : "main";
  const inTarget = await tx.queryOne<{ id: string }>(
    `SELECT id FROM ${targetSchema}.pasteAttachment WHERE storageKey = ? LIMIT 1`,
    [storageKey],
  );
  if (inTarget) return;
  const inOther = await tx.queryOne<{ id: string }>(
    `SELECT id FROM ${otherSchema}.pasteAttachment WHERE storageKey = ? LIMIT 1`,
    [storageKey],
  );
  if (inOther) return;
  const inThoughtTarget = await tx.queryOne<{ id: string }>(
    `SELECT id FROM ${targetSchema}.thoughtAttachment WHERE storageKey = ? LIMIT 1`,
    [storageKey],
  );
  if (inThoughtTarget) return;
  const inThoughtOther = await tx.queryOne<{ id: string }>(
    `SELECT id FROM ${otherSchema}.thoughtAttachment WHERE storageKey = ? LIMIT 1`,
    [storageKey],
  );
  if (inThoughtOther) return;
  await tx.exec(`UPDATE ${targetSchema}.pasteFile SET state = 'deleted' WHERE id = ?`, [storageKey]);
}

async function attachPasteFilesInTx(
  tx: TxHandle,
  schema: Schema,
  pasteId: string,
  inputs: ReadonlyArray<MutationArgsMap["addPasteAttachments"]["attachments"][number]>,
): Promise<void> {
  const current = await tx.query<{
    id: string;
    pasteId: string;
    storageKey: string;
    mediaType: string;
    fileName: string;
    createdAt: number;
    position: number;
    size: number;
  }>(
    `SELECT id, pasteId, storageKey, mediaType, fileName, createdAt, position, size
     FROM ${schema}.pasteAttachment WHERE pasteId = ? ORDER BY position ASC, id ASC LIMIT 101`,
    [pasteId],
  );
  if (current.length > 100) throw httpError(400, "A paste can have up to 100 files.");
  let position = current.reduce((max, row) => Math.max(max, Number(row.position) + 1), 0);
  const retired = new Set<string>();
  const working = [...current];

  for (const input of inputs) {
    const file =
      (await tx.queryOne<{ id: string; mediaType: string; size: number; state: string }>(
        `SELECT id, mediaType, size, state FROM ${schema}.pasteFile WHERE id = ?`,
        [input.storageKey],
      )) ??
      (await tx.queryOne<{ id: string; mediaType: string; size: number; state: string }>(
        `SELECT id, mediaType, size, state FROM ${schema === "main" ? "priv" : "main"}.pasteFile WHERE id = ?`,
        [input.storageKey],
      ));
    if (file && file.state !== "active") throw httpError(400, "This file has been retired. Upload it again.");
    if (file && (file.mediaType !== input.mediaType || (Number(file.size) !== 0 && Number(file.size) !== input.size))) {
      throw httpError(400, "File metadata does not match its stored object.");
    }
    await tx.exec(
      `INSERT OR IGNORE INTO ${schema}.pasteFile (id, fileName, mediaType, size, createdAt, state)
       VALUES (?, ?, ?, ?, ?, 'active')`,
      [input.storageKey, input.fileName, input.mediaType, input.size, input.createdAt],
    );

    const existing = working.filter((row) => row.fileName === input.fileName);
    for (const row of existing) {
      await tx.exec(`DELETE FROM ${schema}.pasteAttachment WHERE id = ?`, [row.id]);
      retired.add(row.storageKey);
    }
    const remaining = working.filter((row) => row.fileName !== input.fileName);
    if (remaining.length >= 100) throw httpError(400, "A paste can have up to 100 files.");
    const row = { ...input, pasteId, position: position++ };
    await tx.exec(
      `INSERT INTO ${schema}.pasteAttachment (id, pasteId, storageKey, mediaType, fileName, createdAt, position, size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.pasteId, row.storageKey, row.mediaType, row.fileName, row.createdAt, row.position, row.size],
    );
    working.splice(0, working.length, ...remaining, row);
  }

  for (const key of retired) {
    await retirePasteFileIfUnused(tx, schema, key);
  }
}

export async function runAuthoritativeMutation(
  rawName: string,
  rawArgs: unknown,
  user: User,
): Promise<MutateResponsePayload> {
  if (!(rawName in mutationSchemas)) {
    throw httpError(400, `Unknown mutation: ${rawName}`);
  }
  const name = rawName as MutationName;
  const args = mutationSchemas[name].parse(rawArgs);

  // Auth gates
  const isCommentMutation =
    name === "createPostComment" ||
    name === "deletePostComment" ||
    name === "createPasteComment" ||
    name === "deletePasteComment";

  if (isCommentMutation) {
    requireAccount(user);
  } else {
    requirePublisher(user);
  }
  const actingUser = user!;

  const postCommitTasks: Array<() => Promise<void>> = [];
  const invalidated = new Set<string>();

  const { publishedHeads } = await withServerWrite(async (db) => {
    const allHeads: PublishedHead[] = [];

    switch (name) {
      case "savePost": {
        const a = args as MutationArgsMap["savePost"];
        invalidated.add("post");
        invalidated.add("postBody");
        invalidated.add("postFacet");
        invalidated.add("postAuthor");
        invalidated.add("author");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");
        const postSearchDoc = buildPostSearchDoc(a.post);
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const p = a.post;
          await tx.exec(
            `INSERT OR REPLACE INTO main.post
             (id, title, date, publishedAt, description, tags, concern, author, form, kind, image, cardImage,
              pinned, readingMinutes, color, contentRevision, colorRevision, colorProjectionVersion, colorStatus, thesis)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              p.id, p.title, p.date, p.publishedAt, p.description, p.tags, p.concern,
              JSON.stringify(["tantaman"]), p.form, p.kind, p.image, p.cardImage,
              p.pinned, p.readingMinutes, p.color, p.contentRevision, p.colorRevision,
              p.colorProjectionVersion, p.colorStatus, p.thesis,
            ],
          );
          await tx.exec(
            `INSERT OR REPLACE INTO main.postBody (id, html, body) VALUES (?, ?, ?)`,
            [p.id, p.html, p.body],
          );
          await tx.exec(`DELETE FROM main.postFacet WHERE postId = ?`, [p.id]);
          for (const f of a.facets) {
            await tx.exec(
              `INSERT INTO main.postFacet (id, postId, facet, value, position) VALUES (?, ?, ?, ?, ?)`,
              [f.id, p.id, f.facet, f.value, f.position],
            );
          }
          await tx.exec(`DELETE FROM main.postAuthor WHERE postId = ?`, [p.id]);
          await tx.exec(
            `INSERT OR IGNORE INTO main.author (id, displayName, glyph, color) VALUES (?, 'Tantaman', 'T', NULL)`,
            [actingUser.subject],
          );
          await tx.exec(
            `INSERT INTO main.postAuthor (id, postId, authorId, position) VALUES (?, ?, ?, 0)`,
            [a.postAuthorId, p.id, actingUser.subject],
          );
          await upsertSearchDocument(tx, "main", postSearchDoc);
        });
        mergeHeads(allHeads, h);
        postCommitTasks.push(() => scheduleSearchEmbedding("main", postSearchDoc));
        break;
      }

      case "deletePost": {
        const a = args as MutationArgsMap["deletePost"];
        invalidated.add("post");
        invalidated.add("postBody");
        invalidated.add("postFacet");
        invalidated.add("postAuthor");
        invalidated.add("postComment");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(`DELETE FROM main.postFacet WHERE postId = ?`, [a.id]);
          await tx.exec(`DELETE FROM main.postAuthor WHERE postId = ?`, [a.id]);
          await tx.exec(`DELETE FROM main.postComment WHERE postId = ?`, [a.id]);
          await tx.exec(`DELETE FROM main.postBody WHERE id = ?`, [a.id]);
          await tx.exec(`DELETE FROM main.post WHERE id = ?`, [a.id]);
          await deleteSearchDocument(tx, "main", "post", a.id);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "createPostComment": {
        const a = args as MutationArgsMap["createPostComment"];
        if (a.comment.authorName !== commentAuthorName(actingUser)) {
          throw httpError(403, "Comment author does not match the signed-in account.");
        }
        invalidated.add("postComment");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const post = await tx.queryOne(`SELECT id FROM main.post WHERE id = ?`, [a.comment.postId]);
          if (!post) throw httpError(404, "Post not found.");
          if (a.comment.parentId !== null) {
            const parent = await tx.queryOne<{ postId: string }>(
              `SELECT postId FROM main.postComment WHERE id = ?`,
              [a.comment.parentId],
            );
            if (!parent || parent.postId !== a.comment.postId) {
              throw httpError(400, "Parent comment not found in this post.");
            }
          }
          await tx.exec(
            `INSERT INTO main.postComment (id, postId, authorId, authorName, parentId, body, createdAt, deletedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
            [
              a.comment.id, a.comment.postId, actingUser.subject, a.comment.authorName,
              a.comment.parentId, a.comment.body, a.comment.createdAt,
            ],
          );
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "deletePostComment": {
        const a = args as MutationArgsMap["deletePostComment"];
        invalidated.add("postComment");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const comment = await tx.queryOne<{ authorId: string; deletedAt: number | null }>(
            `SELECT authorId, deletedAt FROM main.postComment WHERE id = ?`,
            [a.id],
          );
          if (!comment) throw httpError(404, "Comment not found.");
          if (comment.authorId !== actingUser.subject) {
            throw httpError(403, "Only the comment author can delete it.");
          }
          if (comment.deletedAt !== null) return;
          await tx.exec(`UPDATE main.postComment SET body = '', deletedAt = ? WHERE id = ?`, [
            a.deletedAt, a.id,
          ]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "createPasteComment": {
        const a = args as MutationArgsMap["createPasteComment"];
        if (a.comment.authorName !== commentAuthorName(actingUser)) {
          throw httpError(403, "Comment author does not match the signed-in account.");
        }
        if (a.comment.anchor && a.comment.parentId !== null) {
          throw httpError(400, "Only a new thread can be anchored to text.");
        }
        const located = await locateRow<{ id: string }>(db, "paste", a.comment.pasteId);
        if (!located) throw httpError(404, "Paste not found.");
        const schema = located.schema;
        invalidated.add("pasteComment");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          if (a.comment.parentId !== null) {
            const parent = await tx.queryOne<{ pasteId: string }>(
              `SELECT pasteId FROM ${schema}.pasteComment WHERE id = ?`,
              [a.comment.parentId],
            );
            if (!parent || parent.pasteId !== a.comment.pasteId) {
              throw httpError(400, "Parent reply not found in this paste.");
            }
          }
          const anchor = a.comment.anchor;
          await tx.exec(
            `INSERT INTO ${schema}.pasteComment
             (id, pasteId, authorId, authorName, parentId, body, createdAt, deletedAt,
              anchorQuote, anchorPrefix, anchorSuffix, anchorStart)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
            [
              a.comment.id, a.comment.pasteId, actingUser.subject, a.comment.authorName,
              a.comment.parentId, a.comment.body, a.comment.createdAt,
              anchor?.quote ?? null, anchor?.prefix ?? null, anchor?.suffix ?? null, anchor?.start ?? null,
            ],
          );
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "deletePasteComment": {
        const a = args as MutationArgsMap["deletePasteComment"];
        const located = await locateRow<{ authorId: string; deletedAt: number | null }>(db, "pasteComment", a.id);
        if (!located) throw httpError(404, "Reply not found.");
        if (located.row.authorId !== actingUser.subject) {
          throw httpError(403, "Only the reply author can delete it.");
        }
        invalidated.add("pasteComment");
        if (located.row.deletedAt === null) {
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(`UPDATE ${located.schema}.pasteComment SET body = '', deletedAt = ? WHERE id = ?`, [
              a.deletedAt, a.id,
            ]);
          });
          mergeHeads(allHeads, h);
        }
        break;
      }

      case "createPaste": {
        const a = args as MutationArgsMap["createPaste"];
        // Newly created pastes start unshared (`shared = 0`) and live in `priv`.
        invalidated.add("paste");
        invalidated.add("pasteBody");
        invalidated.add("pasteAttachment");
        invalidated.add("pasteFile");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");

        let inherited: Array<{
          storageKey: string;
          mediaType: string;
          fileName: string;
          position: number;
          size: number;
        }> = [];
        let inheritedFiles: Array<Record<string, SqlValue>> = [];
        if (a.paste.parentId !== null) {
          const parentLoc = await locateRow<{ id: string }>(db, "paste", a.paste.parentId);
          if (!parentLoc) throw httpError(404, "Parent paste not found.");
          inherited = await db.query(
            `SELECT storageKey, mediaType, fileName, position, size
             FROM ${parentLoc.schema}.pasteAttachment WHERE pasteId = ? ORDER BY position ASC, id ASC LIMIT 101`,
            [a.paste.parentId],
          );
          if (inherited.length > 100) throw httpError(400, "A paste can have up to 100 files.");
          for (const att of inherited) {
            const pf = await db.queryOne<Record<string, SqlValue>>(
              `SELECT * FROM ${parentLoc.schema}.pasteFile WHERE id = ?`,
              [att.storageKey],
            );
            if (pf) inheritedFiles.push(pf);
          }
        }
        if (!a.paste.body.trim() && inherited.length === 0 && !a.attachments?.length) {
          throw httpError(400, "Body or at least one file is required.");
        }

        const createdTitle = a.paste.title ?? inherited[0]?.fileName ?? a.attachments?.[0]?.fileName ?? null;
        const createdPasteDoc = buildPasteSearchDoc({
          id: a.paste.id,
          title: createdTitle,
          excerpt: a.paste.excerpt,
          language: a.paste.language,
          body: a.paste.body,
          shared: 0,
          sharedAt: null,
          createdAt: a.paste.createdAt,
        });
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(
            `INSERT INTO priv.paste
             (id, authorId, language, title, createdAt, parentId, shared, sharedAt, excerpt, contentRevision, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, '', NULL)`,
            [
              a.paste.id, actingUser.subject, a.paste.language, createdTitle,
              a.paste.createdAt, a.paste.parentId, a.paste.excerpt,
            ],
          );
          await tx.exec(`INSERT INTO priv.pasteBody (id, body) VALUES (?, ?)`, [a.paste.id, a.paste.body]);
          for (const pf of inheritedFiles) {
            await insertRowObject(tx, "priv", "pasteFile", pf, "INSERT OR IGNORE");
          }
          for (const [position, att] of inherited.entries()) {
            await tx.exec(
              `INSERT INTO priv.pasteAttachment (id, pasteId, storageKey, mediaType, fileName, createdAt, position, size)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                `${a.paste.id}:inherited:${position}`, a.paste.id, att.storageKey,
                att.mediaType, att.fileName, a.paste.createdAt, att.position, att.size,
              ],
            );
          }
          if (a.attachments && a.attachments.length > 0) {
            await attachPasteFilesInTx(tx, "priv", a.paste.id, a.attachments);
          }
          await upsertSearchDocument(tx, "priv", createdPasteDoc);
        });
        mergeHeads(allHeads, h);
        postCommitTasks.push(() => cleanupPasteFiles(createServerSql("priv")));
        postCommitTasks.push(() => scheduleSearchEmbedding("priv", createdPasteDoc));
        break;
      }

      case "addPasteAttachments": {
        const a = args as MutationArgsMap["addPasteAttachments"];
        const loc = await locateRow(db, "paste", a.pasteId);
        if (!loc) throw httpError(404, "Paste not found.");
        invalidated.add("paste");
        invalidated.add("pasteAttachment");
        invalidated.add("pasteFile");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await attachPasteFilesInTx(tx, loc.schema, a.pasteId, a.attachments);
        });
        mergeHeads(allHeads, h);
        postCommitTasks.push(() => cleanupPasteFiles(createServerSql(loc.schema)));
        break;
      }

      case "editPaste": {
        const a = args as MutationArgsMap["editPaste"];
        const loc = await locateRow<{
          id: string;
          language: string;
          title: string | null;
          excerpt: string;
          contentRevision: string;
          createdAt: number;
          shared: number;
          sharedAt: number | null;
        }>(db, "paste", a.id);
        if (!loc) throw httpError(404, "Paste not found.");
        if (loc.row.contentRevision !== a.expectedRevision) {
          throw httpError(409, "This paste changed since you opened it. Reload before saving.");
        }
        const existingRev = await db.queryOne(`SELECT id FROM priv.pasteRevision WHERE id = ?`, [a.revisionId]);
        if (existingRev) throw httpError(409, "Revision already exists.");
        const prevBodyRow = await db.queryOne<{ body: string }>(
          `SELECT body FROM ${loc.schema}.pasteBody WHERE id = ?`,
          [a.id],
        );
        const prevBody = prevBodyRow?.body ?? "";

        invalidated.add("paste");
        invalidated.add("pasteBody");
        invalidated.add("pasteAttachment");
        invalidated.add("pasteFile");
        invalidated.add("pasteRevision");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");

        // 1. Insert revision into `priv.pasteRevision` first (revisions are always admin-only in `priv`).
        if (loc.schema === "main") {
          const { publishedHeads: revHeads } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(
              `INSERT INTO priv.pasteRevision (id, pasteId, body, language, title, excerpt, savedAt, authorId)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [a.revisionId, a.id, prevBody, loc.row.language, loc.row.title, loc.row.excerpt, a.updatedAt, actingUser.subject],
            );
          });
          mergeHeads(allHeads, revHeads);
        }

        let editedPasteDoc: SearchDocumentInput | null = null;
        // 2. Update paste + attachments + body in its owning DB (`main` or `priv`).
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          if (loc.schema === "priv") {
            await tx.exec(
              `INSERT INTO priv.pasteRevision (id, pasteId, body, language, title, excerpt, savedAt, authorId)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [a.revisionId, a.id, prevBody, loc.row.language, loc.row.title, loc.row.excerpt, a.updatedAt, actingUser.subject],
            );
          }
          if (a.attachments.length > 0) {
            await attachPasteFilesInTx(tx, loc.schema, a.id, a.attachments);
          }
          const files = await tx.query<{ fileName: string }>(
            `SELECT fileName FROM ${loc.schema}.pasteAttachment WHERE pasteId = ? ORDER BY position ASC, id ASC LIMIT 1`,
            [a.id],
          );
          if (!a.body.trim() && files.length === 0) {
            throw httpError(400, "Body or at least one file is required.");
          }
          const nextTitle = a.title ?? files[0]?.fileName ?? null;
          await tx.exec(
            `UPDATE ${loc.schema}.paste
             SET excerpt = ?, language = ?, title = ?, contentRevision = ?, updatedAt = ?
             WHERE id = ?`,
            [a.excerpt, a.language, nextTitle, a.revisionId, a.updatedAt, a.id],
          );
          await tx.exec(`INSERT OR REPLACE INTO ${loc.schema}.pasteBody (id, body) VALUES (?, ?)`, [a.id, a.body]);
          editedPasteDoc = buildPasteSearchDoc({
            id: a.id,
            title: nextTitle,
            excerpt: a.excerpt,
            language: a.language,
            body: a.body,
            shared: loc.row.shared,
            sharedAt: loc.row.sharedAt,
            createdAt: loc.row.createdAt,
            updatedAt: a.updatedAt,
            contentRevision: a.revisionId,
          });
          await upsertSearchDocument(tx, loc.schema, editedPasteDoc);
        });
        mergeHeads(allHeads, h);
        postCommitTasks.push(() => cleanupPasteFiles(createServerSql(loc.schema)));
        if (editedPasteDoc) {
          const docToEmbed = editedPasteDoc;
          postCommitTasks.push(() => scheduleSearchEmbedding(loc.schema, docToEmbed));
        }
        break;
      }

      case "removePasteAttachment": {
        const a = args as MutationArgsMap["removePasteAttachment"];
        const loc = await locateRow(db, "paste", a.pasteId);
        if (!loc) throw httpError(404, "Paste not found.");
        invalidated.add("pasteAttachment");
        invalidated.add("pasteFile");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const rows = await tx.query<{ id: string; storageKey: string }>(
            `SELECT id, storageKey FROM ${loc.schema}.pasteAttachment WHERE pasteId = ? AND fileName = ? ORDER BY id ASC LIMIT 101`,
            [a.pasteId, a.fileName],
          );
          if (rows.length === 0) throw httpError(404, "File not found.");
          for (const r of rows) {
            await tx.exec(`DELETE FROM ${loc.schema}.pasteAttachment WHERE id = ?`, [r.id]);
          }
          for (const key of new Set(rows.map((r) => r.storageKey))) {
            await retirePasteFileIfUnused(tx, loc.schema, key);
          }
        });
        mergeHeads(allHeads, h);
        postCommitTasks.push(() => cleanupPasteFiles(createServerSql(loc.schema)));
        break;
      }

      case "setPasteShared": {
        const a = args as MutationArgsMap["setPasteShared"];
        const loc = await locateRow<Record<string, SqlValue>>(db, "paste", a.id);
        if (!loc) throw httpError(404, "Paste not found.");
        const dst: Schema = a.shared === 1 ? "main" : "priv";
        invalidated.add("paste");
        invalidated.add("pasteBody");
        invalidated.add("pasteAttachment");
        invalidated.add("pasteFile");
        invalidated.add("pasteComment");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");

        if (loc.schema === dst) {
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(`UPDATE ${dst}.paste SET shared = ?, sharedAt = ? WHERE id = ?`, [
              a.shared, a.sharedAt, a.id,
            ]);
            const nextRank = Number(a.shared === 1 ? (a.sharedAt ?? loc.row.createdAt ?? 0) : (loc.row.createdAt ?? 0));
            const pasteDocId = searchDocId("paste", a.id);
            await tx.exec(`UPDATE ${dst}.searchDocument SET rank = ? WHERE id = ?`, [
              nextRank,
              pasteDocId,
            ]);
            await tx.exec(`UPDATE ${dst}.searchMeta SET timestamp = ? WHERE id = ?`, [
              nextRank,
              pasteDocId,
            ]);
          });
          mergeHeads(allHeads, h);
        } else {
          // Crash-safe two-phase move: insert into destination first, then delete from source.
          const src = loc.schema;
          const bodyRow = await db.queryOne<Record<string, SqlValue>>(
            `SELECT * FROM ${src}.pasteBody WHERE id = ?`,
            [a.id],
          );
          const atts = await db.query<Record<string, SqlValue>>(
            `SELECT * FROM ${src}.pasteAttachment WHERE pasteId = ?`,
            [a.id],
          );
          const comments = await db.query<Record<string, SqlValue>>(
            `SELECT * FROM ${src}.pasteComment WHERE pasteId = ?`,
            [a.id],
          );
          const fileRows: Array<Record<string, SqlValue>> = [];
          for (const key of new Set(atts.map((r) => String(r.storageKey)))) {
            const pf = await db.queryOne<Record<string, SqlValue>>(`SELECT * FROM ${src}.pasteFile WHERE id = ?`, [key]);
            if (pf) fileRows.push(pf);
          }
          const existingEmb = await readExistingSearchEmbedding(db, src, "paste", a.id);

          const updatedPaste = { ...loc.row, shared: a.shared, sharedAt: a.sharedAt };
          const movedPasteDoc = buildPasteSearchDoc({
            id: a.id,
            title: loc.row.title != null ? String(loc.row.title) : null,
            excerpt: String(loc.row.excerpt ?? ""),
            language: String(loc.row.language ?? ""),
            body: String(bodyRow?.body ?? ""),
            shared: a.shared,
            sharedAt: a.sharedAt,
            createdAt: Number(loc.row.createdAt ?? 0),
            updatedAt: loc.row.updatedAt != null ? Number(loc.row.updatedAt) : null,
            contentRevision: String(loc.row.contentRevision ?? ""),
          });
          const { publishedHeads: dstHeads } = await db.withWriteTransaction(async (tx) => {
            await insertRowObject(tx, dst, "paste", updatedPaste, "INSERT OR REPLACE");
            if (bodyRow) await insertRowObject(tx, dst, "pasteBody", bodyRow, "INSERT OR REPLACE");
            for (const pf of fileRows) await insertRowObject(tx, dst, "pasteFile", pf, "INSERT OR REPLACE");
            for (const att of atts) await insertRowObject(tx, dst, "pasteAttachment", att, "INSERT OR REPLACE");
            for (const c of comments) await insertRowObject(tx, dst, "pasteComment", c, "INSERT OR REPLACE");
            await upsertSearchDocument(tx, dst, movedPasteDoc, existingEmb);
          });
          mergeHeads(allHeads, dstHeads);

          const { publishedHeads: srcHeads } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(`DELETE FROM ${src}.pasteComment WHERE pasteId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.pasteAttachment WHERE pasteId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.pasteBody WHERE id = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.paste WHERE id = ?`, [a.id]);
            await deleteSearchDocument(tx, src, "paste", a.id);
          });
          mergeHeads(allHeads, srcHeads);
          if (!existingEmb) {
            postCommitTasks.push(() => scheduleSearchEmbedding(dst, movedPasteDoc));
          }
        }
        break;
      }

      case "deletePaste": {
        const a = args as MutationArgsMap["deletePaste"];
        const loc = await locateRow<{ id: string; parentId: string | null }>(db, "paste", a.id);
        if (!loc) throw httpError(404, "Paste not found.");
        invalidated.add("paste");
        invalidated.add("pasteBody");
        invalidated.add("pasteAttachment");
        invalidated.add("pasteFile");
        invalidated.add("pasteRevision");
        invalidated.add("pasteComment");
        invalidated.add("framingNode");
        invalidated.add("framingEdge");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");

        // Reconnect forks & remove dangling framing references in BOTH schemas cleanly.
        for (const schema of ["main", "priv"] as const) {
          const hasWork =
            schema === loc.schema ||
            schema === "priv" ||
            Boolean(await db.queryOne(`SELECT id FROM ${schema}.paste WHERE parentId = ? LIMIT 1`, [a.id])) ||
            Boolean(await db.queryOne(`SELECT id FROM ${schema}.framingNode WHERE itemType = 'paste' AND itemId = ? LIMIT 1`, [a.id]));
          if (!hasWork) continue;

          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(`UPDATE ${schema}.paste SET parentId = ? WHERE parentId = ?`, [loc.row.parentId, a.id]);
            const refNodes = await tx.query<{ id: string }>(
              `SELECT id FROM ${schema}.framingNode WHERE itemType = 'paste' AND itemId = ?`,
              [a.id],
            );
            for (const n of refNodes) {
              await tx.exec(`DELETE FROM ${schema}.framingEdge WHERE sourceNodeId = ? OR targetNodeId = ?`, [n.id, n.id]);
              await tx.exec(`DELETE FROM ${schema}.framingNode WHERE id = ?`, [n.id]);
            }
            if (schema === "priv") {
              await tx.exec(`DELETE FROM priv.pasteRevision WHERE pasteId = ?`, [a.id]);
            }
            if (schema === loc.schema) {
              const atts = await tx.query<{ id: string; storageKey: string }>(
                `SELECT id, storageKey FROM ${schema}.pasteAttachment WHERE pasteId = ?`,
                [a.id],
              );
              await tx.exec(`DELETE FROM ${schema}.pasteAttachment WHERE pasteId = ?`, [a.id]);
              for (const key of new Set(atts.map((r) => r.storageKey))) {
                await retirePasteFileIfUnused(tx, schema, key);
              }
              await tx.exec(`DELETE FROM ${schema}.pasteComment WHERE pasteId = ?`, [a.id]);
              await tx.exec(`DELETE FROM ${schema}.pasteBody WHERE id = ?`, [a.id]);
              await tx.exec(`DELETE FROM ${schema}.paste WHERE id = ?`, [a.id]);
              await deleteSearchDocument(tx, schema, "paste", a.id);
            }
          });
          mergeHeads(allHeads, h);
        }
        postCommitTasks.push(() => cleanupPasteFiles(createServerSql(loc.schema)));
        break;
      }

      case "createThought": {
        const a = args as MutationArgsMap["createThought"];
        const schema: Schema = a.thought.private === 1 ? "priv" : "main";
        invalidated.add("thought");
        invalidated.add("thoughtTag");
        invalidated.add("tag");
        invalidated.add("thoughtAttachment");
        invalidated.add("thoughtEdge");
        invalidated.add("project");
        invalidated.add("task");
        invalidated.add("taskDependency");
        invalidated.add("event");
        invalidated.add("question");
        invalidated.add("location");
        invalidated.add("book");
        invalidated.add("movie");
        invalidated.add("thoughtMovie");
        invalidated.add("album");
        invalidated.add("thoughtAlbum");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");

        if (a.thought.parentId !== null) {
          const parentLoc = await locateRow<{ id: string }>(db, "thought", a.thought.parentId);
          if (!parentLoc) throw httpError(404, "Parent thought not found.");
        }

        // Walk ancestry across BOTH DBs to find draft project capture (mirrors shared/app-def.ts)
        let capturedProjectId: string | null = a.enrichments.projects[0]?.id ?? null;
        let ancestorId: string | null = capturedProjectId === null ? a.thought.parentId : null;
        let hops = 0;
        while (capturedProjectId === null && ancestorId !== null && hops++ < 200) {
          const draft =
            (await db.queryOne<{ id: string }>(
              `SELECT id FROM main.project WHERE thoughtId = ? AND status = 'draft' ORDER BY id ASC LIMIT 1`,
              [ancestorId],
            )) ??
            (await db.queryOne<{ id: string }>(
              `SELECT id FROM priv.project WHERE thoughtId = ? AND status = 'draft' ORDER BY id ASC LIMIT 1`,
              [ancestorId],
            ));
          if (draft) {
            capturedProjectId = draft.id;
            break;
          }
          const anc = await locateRow<{ parentId: string | null }>(db, "thought", ancestorId);
          ancestorId = anc?.row.parentId ?? null;
        }

        // Pre-resolve cross-DB blocker task metadata for taskDependencies
        const validDeps: Array<{ id: string; blockerTaskId: string; blockedTaskId: string; createdAt: number; targetSchema: Schema }> = [];
        for (const dep of a.enrichments.taskDependencies) {
          const blockerLoc = await locateRow<{ thoughtId: string | null; projectId: string | null }>(db, "task", dep.blockerTaskId);
          if (
            blockerLoc &&
            blockerLoc.row.thoughtId === a.thought.parentId &&
            typeof blockerLoc.row.projectId === "string" &&
            blockerLoc.row.projectId === capturedProjectId
          ) {
            validDeps.push({
              ...dep,
              targetSchema: blockerLoc.schema === "main" && schema === "main" ? "main" : "priv",
            });
          }
        }

        // Pre-resolve edge target privacy so cross-boundary edges stay in `priv`
        const edgePlacements: Array<{
          input: MutationArgsMap["createThought"]["edges"][number];
          edgeSchema: Schema;
        }> = [];
        for (const edge of a.edges) {
          const targetLoc = await locateRow<{ id: string }>(db, "thought", edge.targetId);
          const targetIsPublic = targetLoc?.schema === "main";
          edgePlacements.push({
            input: edge,
            edgeSchema: schema === "main" && targetIsPublic ? "main" : "priv",
          });
        }

        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(
            `INSERT INTO ${schema}.thought
             (id, authorId, body, bodyHash, createdAt, updatedAt, version, parentId, color, private,
              contentRevision, colorRevision, colorProjectionVersion, colorStatus)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, NULL, NULL, 'pending')`,
            [
              a.thought.id, actingUser.subject, a.thought.body, a.thought.bodyHash,
              a.thought.createdAt, a.thought.updatedAt, a.thought.parentId, a.thought.private,
              a.thought.contentRevision,
            ],
          );

          for (const p of a.enrichments.projects) {
            await tx.exec(
              `INSERT INTO ${schema}.project (id, thoughtId, authorId, title, description, status, createdAt, archivedAt, private)
               VALUES (?, ?, ?, ?, ?, 'draft', ?, NULL, ?)`,
              [p.id, a.thought.id, actingUser.subject, p.title, p.description, p.createdAt, a.thought.private],
            );
          }

          for (const t of a.enrichments.tasks) {
            await tx.exec(
              `INSERT INTO ${schema}.task (id, thoughtId, projectId, title, description, createdAt, completedAt, deprioritizedAt, position, private)
               VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
              [t.id, a.thought.id, capturedProjectId, t.title, t.description, t.createdAt, a.thought.private],
            );
          }

          for (const dep of validDeps.filter((d) => d.targetSchema === schema)) {
            await tx.exec(
              `INSERT OR IGNORE INTO ${schema}.taskDependency (id, blockerTaskId, blockedTaskId, createdAt)
               VALUES (?, ?, ?, ?)`,
              [dep.id, dep.blockerTaskId, dep.blockedTaskId, dep.createdAt],
            );
          }

          for (const ev of a.enrichments.events) {
            await tx.exec(
              `INSERT INTO ${schema}.event (id, thoughtId, title, description, dateText, dateEpoch, createdAt)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [ev.id, a.thought.id, ev.title, ev.description, ev.dateText, ev.dateEpoch, ev.createdAt],
            );
          }

          for (const q of a.enrichments.questions) {
            await tx.exec(
              `INSERT INTO ${schema}.question (id, thoughtId, title, description, createdAt, answeredAt)
               VALUES (?, ?, ?, ?, ?, NULL)`,
              [q.id, a.thought.id, q.title, q.description, q.createdAt],
            );
          }

          for (const loc of a.enrichments.locations) {
            await tx.exec(
              `INSERT INTO ${schema}.location
               (id, thoughtId, title, description, latitude, longitude, resolvedName, sourceRevision, resolutionRevision, resolutionStatus, createdAt)
               VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, 'pending', ?)`,
              [loc.id, a.thought.id, loc.title, loc.description, loc.sourceRevision, loc.createdAt],
            );
          }

          for (const m of a.enrichments.movies) {
            const existing = await tx.queryOne<{ id: string }>(
              `SELECT id FROM ${schema}.movie WHERE normalizedTitle = ? ORDER BY id ASC LIMIT 1`,
              [m.normalizedTitle],
            );
            const movieId = existing?.id ?? m.id;
            if (!existing) {
              await tx.exec(
                `INSERT INTO ${schema}.movie
                 (id, title, normalizedTitle, description, posterUrl, year, tmdbId, voteAverage, voteCount, metadataStatus, metadataProjectionVersion, createdAt)
                 VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 'pending', NULL, ?)`,
                [movieId, m.title, m.normalizedTitle, m.description, m.createdAt],
              );
            }
            await tx.exec(
              `INSERT INTO ${schema}.thoughtMovie (id, thoughtId, movieId, description, createdAt)
               VALUES (?, ?, ?, ?, ?)`,
              [m.linkId, a.thought.id, movieId, m.description, m.createdAt],
            );
          }

          for (const b of a.enrichments.books) {
            await tx.exec(
              `INSERT INTO ${schema}.book
               (id, thoughtId, title, description, coverUrl, author, year, openLibraryKey, metadataStatus, metadataProjectionVersion, createdAt)
               VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, 'pending', NULL, ?)`,
              [b.id, a.thought.id, b.title, b.description, b.createdAt],
            );
          }

          for (const al of a.enrichments.albums) {
            const existing = await tx.queryOne<{ id: string }>(
              `SELECT id FROM ${schema}.album WHERE normalizedTitle = ? ORDER BY id ASC LIMIT 1`,
              [al.normalizedTitle],
            );
            const albumId = existing?.id ?? al.id;
            if (!existing) {
              await tx.exec(
                `INSERT INTO ${schema}.album
                 (id, title, normalizedTitle, artist, year, coverUrl, itunesId, genre, metadataStatus, metadataProjectionVersion, createdAt)
                 VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, 'pending', NULL, ?)`,
                [albumId, al.title, al.normalizedTitle, al.createdAt],
              );
            }
            await tx.exec(
              `INSERT INTO ${schema}.thoughtAlbum (id, thoughtId, albumId, description, createdAt)
               VALUES (?, ?, ?, ?, ?)`,
              [al.linkId, a.thought.id, albumId, al.description, al.createdAt],
            );
          }

          for (const tag of a.tags) {
            await tx.exec(
              `INSERT OR IGNORE INTO ${schema}.tag (id, name, normalizedName) VALUES (?, ?, ?)`,
              [tag.tagId, tag.name, tag.normalizedName],
            );
            await tx.exec(
              `INSERT INTO ${schema}.thoughtTag (id, thoughtId, tagId, position) VALUES (?, ?, ?, ?)`,
              [tag.id, a.thought.id, tag.tagId, tag.position],
            );
          }

          for (const att of a.attachments) {
            await tx.exec(
              `INSERT INTO ${schema}.thoughtAttachment (id, thoughtId, storageKey, mediaType, fileName, createdAt, position)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [att.id, a.thought.id, att.storageKey, att.mediaType, att.fileName, att.createdAt, att.position],
            );
          }

          for (const ep of edgePlacements.filter((e) => e.edgeSchema === schema)) {
            await tx.exec(
              `INSERT INTO ${schema}.thoughtEdge (id, sourceId, targetId, kind, createdAt) VALUES (?, ?, ?, ?, ?)`,
              [ep.input.id, a.thought.id, ep.input.targetId, ep.input.kind, ep.input.createdAt],
            );
          }

          await upsertSearchDocument(tx, schema, buildThoughtSearchDoc(a.thought));
        });
        mergeHeads(allHeads, h);

        // If a public thought had cross-boundary deps or edges pointing at a private thought, store them in `priv`.
        const privCrossDeps = validDeps.filter((d) => d.targetSchema !== schema);
        const privCrossEdges = edgePlacements.filter((e) => e.edgeSchema !== schema);
        if (privCrossDeps.length > 0 || privCrossEdges.length > 0) {
          const { publishedHeads: h2 } = await db.withWriteTransaction(async (tx) => {
            for (const dep of privCrossDeps) {
              await tx.exec(
                `INSERT OR IGNORE INTO priv.taskDependency (id, blockerTaskId, blockedTaskId, createdAt) VALUES (?, ?, ?, ?)`,
                [dep.id, dep.blockerTaskId, dep.blockedTaskId, dep.createdAt],
              );
            }
            for (const ep of privCrossEdges) {
              await tx.exec(
                `INSERT INTO priv.thoughtEdge (id, sourceId, targetId, kind, createdAt) VALUES (?, ?, ?, ?, ?)`,
                [ep.input.id, a.thought.id, ep.input.targetId, ep.input.kind, ep.input.createdAt],
              );
            }
          });
          mergeHeads(allHeads, h2);
        }

        postCommitTasks.push(() =>
          scheduleThoughtEnrichments(createServerSql(schema), a.enrichments, resolveEnrichmentConfig()),
        );
        postCommitTasks.push(() => scheduleSearchEmbedding(schema, buildThoughtSearchDoc(a.thought)));
        break;
      }

      case "updateMovie": {
        const a = args as MutationArgsMap["updateMovie"];
        const inPub = await db.queryOne(`SELECT id FROM main.movie WHERE id = ?`, [a.id]);
        const inPriv = await db.queryOne(`SELECT id FROM priv.movie WHERE id = ?`, [a.id]);
        if (!inPub && !inPriv) throw httpError(404, "Movie not found.");
        invalidated.add("movie");
        const schemasToUpdate: Schema[] = [...(inPub ? ["main" as const] : []), ...(inPriv ? ["priv" as const] : [])];
        for (const s of schemasToUpdate) {
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(
              `UPDATE ${s}.movie
               SET title = ?, normalizedTitle = ?, tmdbId = ?,
                   posterUrl = NULL, year = NULL, voteAverage = NULL, voteCount = NULL,
                   metadataStatus = 'pending', metadataProjectionVersion = NULL
               WHERE id = ?`,
              [a.title, a.normalizedTitle, a.tmdbId, a.id],
            );
          });
          mergeHeads(allHeads, h);
          postCommitTasks.push(() =>
            scheduleMovieEnrichment(createServerSql(s), a, resolveEnrichmentConfig().tmdbApiKey),
          );
        }
        break;
      }

      case "editThought": {
        const a = args as MutationArgsMap["editThought"];
        const loc = await locateRow<Record<string, SqlValue>>(db, "thought", a.id);
        if (!loc) throw httpError(404, "Thought not found.");
        const cur = loc.row;
        if (cur.authorId !== actingUser.subject) throw httpError(403, "Only the thought author can edit it.");
        if (Number(cur.version) !== a.expectedVersion) {
          throw httpError(409, "The thought changed since this edit began.");
        }
        const bodyChanged = cur.body !== a.body;
        if (!bodyChanged && cur.bodyHash !== a.bodyHash) {
          throw httpError(400, "An unchanged body must retain its body hash.");
        }

        const nextPrivate = a.private !== undefined ? a.private : Number(cur.private);
        const dst: Schema = nextPrivate === 1 ? "priv" : "main";
        const src: Schema = loc.schema;

        invalidated.add("thought");
        invalidated.add("thoughtHistory");
        invalidated.add("thoughtAttachment");
        invalidated.add("thoughtTag");
        invalidated.add("tag");
        invalidated.add("searchDocument");
        invalidated.add("searchMeta");

        // 1. Apply in-place updates in `src` first (or directly compute updated row for move)
        if (src === dst) {
          const editedThoughtDoc = bodyChanged
            ? buildThoughtSearchDoc({
                id: a.id,
                body: a.body,
                createdAt: Number(cur.createdAt),
                color: cur.color != null ? String(cur.color) : null,
                contentRevision: a.contentRevision,
              })
            : null;
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            if (bodyChanged) {
              await tx.exec(
                `INSERT INTO ${src}.thoughtHistory (id, thoughtId, version, body, bodyHash, writtenAt, replacedAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [a.historyId, a.id, Number(cur.version), String(cur.body), String(cur.bodyHash), Number(cur.updatedAt), a.updatedAt],
              );
              await tx.exec(
                `UPDATE ${src}.thought
                 SET body = ?, bodyHash = ?, updatedAt = ?, version = ?, contentRevision = ?, colorStatus = 'pending'
                 WHERE id = ?`,
                [a.body, a.bodyHash, a.updatedAt, Number(cur.version) + 1, a.contentRevision, a.id],
              );
              const oldTagRows = await tx.query<{ id: string; tagId: string }>(
                `SELECT id, tagId FROM ${src}.thoughtTag WHERE thoughtId = ?`,
                [a.id],
              );
              const oldTagIds = new Set(oldTagRows.map((r) => r.tagId));
              await tx.exec(`DELETE FROM ${src}.thoughtTag WHERE thoughtId = ?`, [a.id]);
              for (const tag of a.tags) {
                await tx.exec(`INSERT OR IGNORE INTO ${src}.tag (id, name, normalizedName) VALUES (?, ?, ?)`, [
                  tag.tagId, tag.name, tag.normalizedName,
                ]);
                await tx.exec(`INSERT INTO ${src}.thoughtTag (id, thoughtId, tagId, position) VALUES (?, ?, ?, ?)`, [
                  tag.id, a.id, tag.tagId, tag.position,
                ]);
              }
              for (const tagId of oldTagIds) {
                const rem = await tx.queryOne(`SELECT id FROM ${src}.thoughtTag WHERE tagId = ? LIMIT 1`, [tagId]);
                if (!rem) await tx.exec(`DELETE FROM ${src}.tag WHERE id = ?`, [tagId]);
              }
              if (editedThoughtDoc) {
                await upsertSearchDocument(tx, src, editedThoughtDoc);
              }
            }
            for (const att of a.attachments) {
              await tx.exec(
                `INSERT INTO ${src}.thoughtAttachment (id, thoughtId, storageKey, mediaType, fileName, createdAt, position)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [att.id, a.id, att.storageKey, att.mediaType, att.fileName, att.createdAt, att.position],
              );
            }
          });
          mergeHeads(allHeads, h);
          if (editedThoughtDoc) {
            postCommitTasks.push(() => scheduleSearchEmbedding(src, editedThoughtDoc));
          }
        } else {
          // Cross-DB visibility move for a thought and all thought-owned child records!
          invalidated.add("event");
          invalidated.add("question");
          invalidated.add("location");
          invalidated.add("book");
          invalidated.add("thoughtMovie");
          invalidated.add("thoughtAlbum");
          invalidated.add("thoughtBookmark");
          invalidated.add("thoughtEdge");

          const histRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.thoughtHistory WHERE thoughtId = ?`, [a.id]);
          const attRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.thoughtAttachment WHERE thoughtId = ?`, [a.id]);
          const tagLinkRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.thoughtTag WHERE thoughtId = ?`, [a.id]);
          const eventRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.event WHERE thoughtId = ?`, [a.id]);
          const questionRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.question WHERE thoughtId = ?`, [a.id]);
          const locationRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.location WHERE thoughtId = ?`, [a.id]);
          const bookRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.book WHERE thoughtId = ?`, [a.id]);
          const tmRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.thoughtMovie WHERE thoughtId = ?`, [a.id]);
          const taRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.thoughtAlbum WHERE thoughtId = ?`, [a.id]);
          const tbRows = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.thoughtBookmark WHERE thoughtId = ?`, [a.id]);

          // Copy referenced shared entities (tag, movie, album, bookmark) into `dst` so `dst` is self-contained
          const tagProfiles: Array<Record<string, SqlValue>> = [];
          for (const tid of new Set(tagLinkRows.map((r) => String(r.tagId)))) {
            const r = await db.queryOne<Record<string, SqlValue>>(`SELECT * FROM ${src}.tag WHERE id = ?`, [tid]);
            if (r) tagProfiles.push(r);
          }
          const movieProfiles: Array<Record<string, SqlValue>> = [];
          for (const mid of new Set(tmRows.map((r) => String(r.movieId)))) {
            const r = await db.queryOne<Record<string, SqlValue>>(`SELECT * FROM ${src}.movie WHERE id = ?`, [mid]);
            if (r) movieProfiles.push(r);
          }
          const albumProfiles: Array<Record<string, SqlValue>> = [];
          for (const aid of new Set(taRows.map((r) => String(r.albumId)))) {
            const r = await db.queryOne<Record<string, SqlValue>>(`SELECT * FROM ${src}.album WHERE id = ?`, [aid]);
            if (r) albumProfiles.push(r);
          }
          const bmProfiles: Array<Record<string, SqlValue>> = [];
          for (const bid of new Set(tbRows.map((r) => String(r.bookmarkId)))) {
            const r = await db.queryOne<Record<string, SqlValue>>(`SELECT * FROM ${src}.bookmark WHERE id = ?`, [bid]);
            if (r) bmProfiles.push(r);
          }

          const updatedThought: Record<string, SqlValue> = {
            ...cur,
            private: nextPrivate,
            ...(bodyChanged
              ? {
                  body: a.body,
                  bodyHash: a.bodyHash,
                  updatedAt: a.updatedAt,
                  version: Number(cur.version) + 1,
                  contentRevision: a.contentRevision,
                  colorStatus: "pending",
                }
              : {}),
          };

          const existingEmb = bodyChanged ? null : await readExistingSearchEmbedding(db, src, "thought", a.id);
          const movedThoughtDoc = buildThoughtSearchDoc({
            id: a.id,
            body: String(updatedThought.body),
            createdAt: Number(cur.createdAt),
            color: updatedThought.color != null ? String(updatedThought.color) : null,
            contentRevision: String(updatedThought.contentRevision ?? cur.contentRevision ?? ""),
          });

          // Phase 1: Insert into destination DB
          const { publishedHeads: dstHeads } = await db.withWriteTransaction(async (tx) => {
            await insertRowObject(tx, dst, "thought", updatedThought, "INSERT OR REPLACE");
            for (const r of histRows) await insertRowObject(tx, dst, "thoughtHistory", r, "INSERT OR REPLACE");
            if (bodyChanged) {
              await tx.exec(
                `INSERT OR REPLACE INTO ${dst}.thoughtHistory (id, thoughtId, version, body, bodyHash, writtenAt, replacedAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [a.historyId, a.id, Number(cur.version), String(cur.body), String(cur.bodyHash), Number(cur.updatedAt), a.updatedAt],
              );
            }
            for (const r of attRows) await insertRowObject(tx, dst, "thoughtAttachment", r, "INSERT OR REPLACE");
            for (const att of a.attachments) {
              await tx.exec(
                `INSERT OR REPLACE INTO ${dst}.thoughtAttachment (id, thoughtId, storageKey, mediaType, fileName, createdAt, position)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [att.id, a.id, att.storageKey, att.mediaType, att.fileName, att.createdAt, att.position],
              );
            }
            if (bodyChanged) {
              for (const tag of a.tags) {
                await tx.exec(`INSERT OR IGNORE INTO ${dst}.tag (id, name, normalizedName) VALUES (?, ?, ?)`, [
                  tag.tagId, tag.name, tag.normalizedName,
                ]);
                await tx.exec(`INSERT OR REPLACE INTO ${dst}.thoughtTag (id, thoughtId, tagId, position) VALUES (?, ?, ?, ?)`, [
                  tag.id, a.id, tag.tagId, tag.position,
                ]);
              }
            } else {
              for (const r of tagProfiles) await insertRowObject(tx, dst, "tag", r, "INSERT OR IGNORE");
              for (const r of tagLinkRows) await insertRowObject(tx, dst, "thoughtTag", r, "INSERT OR REPLACE");
            }
            for (const r of eventRows) await insertRowObject(tx, dst, "event", r, "INSERT OR REPLACE");
            for (const r of questionRows) await insertRowObject(tx, dst, "question", r, "INSERT OR REPLACE");
            for (const r of locationRows) await insertRowObject(tx, dst, "location", r, "INSERT OR REPLACE");
            for (const r of bookRows) await insertRowObject(tx, dst, "book", r, "INSERT OR REPLACE");
            for (const r of movieProfiles) await insertRowObject(tx, dst, "movie", r, "INSERT OR IGNORE");
            for (const r of tmRows) await insertRowObject(tx, dst, "thoughtMovie", r, "INSERT OR REPLACE");
            for (const r of albumProfiles) await insertRowObject(tx, dst, "album", r, "INSERT OR IGNORE");
            for (const r of taRows) await insertRowObject(tx, dst, "thoughtAlbum", r, "INSERT OR REPLACE");
            for (const r of bmProfiles) await insertRowObject(tx, dst, "bookmark", r, "INSERT OR IGNORE");
            for (const r of tbRows) await insertRowObject(tx, dst, "thoughtBookmark", r, "INSERT OR REPLACE");
            await upsertSearchDocument(tx, dst, movedThoughtDoc, existingEmb);
          });
          mergeHeads(allHeads, dstHeads);

          // Phase 2: Delete from source DB
          const { publishedHeads: srcHeads } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(`DELETE FROM ${src}.thoughtHistory WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.thoughtAttachment WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.thoughtTag WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.event WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.question WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.location WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.book WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.thoughtMovie WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.thoughtAlbum WHERE thoughtId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.thoughtBookmark WHERE thoughtId = ?`, [a.id]);
            for (const tid of new Set(tagLinkRows.map((r) => String(r.tagId)))) {
              const rem = await tx.queryOne(`SELECT id FROM ${src}.thoughtTag WHERE tagId = ? LIMIT 1`, [tid]);
              if (!rem) await tx.exec(`DELETE FROM ${src}.tag WHERE id = ?`, [tid]);
            }
            await tx.exec(`DELETE FROM ${src}.thought WHERE id = ?`, [a.id]);
            await deleteSearchDocument(tx, src, "thought", a.id);
          });
          mergeHeads(allHeads, srcHeads);
          if (!existingEmb) {
            postCommitTasks.push(() => scheduleSearchEmbedding(dst, movedThoughtDoc));
          }
        }
        break;
      }

      case "deleteThought": {
        const a = args as MutationArgsMap["deleteThought"];
        const rootLoc = await locateRow<{ id: string; authorId: string }>(db, "thought", a.id);
        if (!rootLoc) throw httpError(404, "Thought not found.");
        if (rootLoc.row.authorId !== actingUser.subject) {
          throw httpError(403, "Only the thought author can delete it.");
        }

        // Collect entire reply subtree across BOTH `main` and `priv`
        const subtree: Array<{ id: string; schema: Schema }> = [];
        const seen = new Set<string>();
        const queue: Array<{ id: string; schema: Schema }> = [{ id: a.id, schema: rootLoc.schema }];
        while (queue.length > 0) {
          const item = queue.shift()!;
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          subtree.push(item);
          if (subtree.length > 10_000) throw httpError(400, "Thought reply subtree exceeds the 10,000-row deletion limit.");
          for (const s of ["main", "priv"] as const) {
            const children = await db.query<{ id: string; authorId: string }>(
              `SELECT id, authorId FROM ${s}.thought WHERE parentId = ? ORDER BY id ASC LIMIT 10001`,
              [item.id],
            );
            for (const c of children) {
              if (c.authorId !== actingUser.subject) {
                throw httpError(403, "A reply subtree contains a thought owned by another author.");
              }
              queue.push({ id: c.id, schema: s });
            }
          }
        }

        for (const t of [
          "thought", "thoughtHistory", "thoughtAttachment", "thoughtTag", "tag", "thoughtEdge",
          "event", "question", "location", "book", "thoughtMovie", "thoughtAlbum", "thoughtBookmark",
          "clusterMembership", "task", "project", "framingNode", "framingEdge", "searchDocument", "searchMeta",
        ]) {
          invalidated.add(t);
        }

        const allIds = subtree.map((x) => x.id);
        for (const schema of ["main", "priv"] as const) {
          const idsInSchema = subtree.filter((x) => x.schema === schema).map((x) => x.id);
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            const orphanedTags = new Set<string>();
            for (const tid of allIds) {
              // Edges, tasks, projects, framingNodes, clusterMemberships can exist in either schema
              await tx.exec(`DELETE FROM ${schema}.thoughtEdge WHERE sourceId = ? OR targetId = ?`, [tid, tid]);
              await tx.exec(`UPDATE ${schema}.task SET thoughtId = NULL WHERE thoughtId = ?`, [tid]);
              await tx.exec(`UPDATE ${schema}.project SET thoughtId = NULL WHERE thoughtId = ?`, [tid]);
              if (schema === "priv") {
                await tx.exec(`DELETE FROM priv.clusterMembership WHERE itemKind = 'thought' AND itemId = ?`, [tid]);
              }
              const fnodes = await tx.query<{ id: string }>(
                `SELECT id FROM ${schema}.framingNode WHERE itemType = 'thought' AND itemId = ?`,
                [tid],
              );
              for (const fn of fnodes) {
                await tx.exec(`DELETE FROM ${schema}.framingEdge WHERE sourceNodeId = ? OR targetNodeId = ?`, [fn.id, fn.id]);
                await tx.exec(`DELETE FROM ${schema}.framingNode WHERE id = ?`, [fn.id]);
              }
            }
            for (const tid of idsInSchema) {
              const ttags = await tx.query<{ tagId: string }>(`SELECT tagId FROM ${schema}.thoughtTag WHERE thoughtId = ?`, [tid]);
              for (const r of ttags) orphanedTags.add(r.tagId);
              await tx.exec(`DELETE FROM ${schema}.thoughtTag WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.thoughtHistory WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.thoughtAttachment WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.event WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.question WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.location WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.book WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.thoughtMovie WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.thoughtAlbum WHERE thoughtId = ?`, [tid]);
              await tx.exec(`DELETE FROM ${schema}.thoughtBookmark WHERE thoughtId = ?`, [tid]);
              await deleteSearchDocument(tx, schema, "thought", tid);
            }
            for (const tagId of orphanedTags) {
              const rem = await tx.queryOne(`SELECT id FROM ${schema}.thoughtTag WHERE tagId = ? LIMIT 1`, [tagId]);
              if (!rem) await tx.exec(`DELETE FROM ${schema}.tag WHERE id = ?`, [tagId]);
            }
            for (const tid of [...idsInSchema].reverse()) {
              await tx.exec(`DELETE FROM ${schema}.thought WHERE id = ?`, [tid]);
            }
          });
          mergeHeads(allHeads, h);
        }
        break;
      }

      case "updateTaskState": {
        const a = args as MutationArgsMap["updateTaskState"];
        const loc = await locateRow(db, "task", a.id);
        if (!loc) throw httpError(404, "Task not found.");
        invalidated.add("task");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const sets: string[] = [];
          const vals: SqlValue[] = [];
          if (a.completedAt !== undefined) {
            sets.push("completedAt = ?");
            vals.push(a.completedAt);
          }
          if (a.deprioritizedAt !== undefined) {
            sets.push("deprioritizedAt = ?");
            vals.push(a.deprioritizedAt);
          }
          vals.push(a.id);
          await tx.exec(`UPDATE ${loc.schema}.task SET ${sets.join(", ")} WHERE id = ?`, vals);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "updateQuestionState": {
        const a = args as MutationArgsMap["updateQuestionState"];
        const loc = await locateRow(db, "question", a.id);
        if (!loc) throw httpError(404, "Question not found.");
        invalidated.add("question");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(`UPDATE ${loc.schema}.question SET answeredAt = ? WHERE id = ?`, [a.answeredAt, a.id]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "updateProjectStatus": {
        const a = args as MutationArgsMap["updateProjectStatus"];
        const loc = await locateRow<{ authorId: string }>(db, "project", a.id);
        if (!loc) throw httpError(404, "Project not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the project author can update it.");
        if (a.status === "archived" && a.archivedAt === null) throw httpError(400, "Archived projects need an archive timestamp.");
        if (a.status !== "archived" && a.archivedAt !== null) throw httpError(400, "Only archived projects may have an archive timestamp.");
        invalidated.add("project");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(`UPDATE ${loc.schema}.project SET status = ?, archivedAt = ? WHERE id = ?`, [
            a.status, a.archivedAt, a.id,
          ]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "createFraming": {
        const a = args as MutationArgsMap["createFraming"];
        const schema: Schema = a.framing.private === 1 ? "priv" : "main";
        invalidated.add("framing");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(
            `INSERT INTO ${schema}.framing (id, authorId, name, description, createdAt, updatedAt, private, defaultView)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              a.framing.id, actingUser.subject, a.framing.name, a.framing.description,
              a.framing.createdAt, a.framing.updatedAt, a.framing.private, a.framing.defaultView ?? "canvas",
            ],
          );
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "updateFraming": {
        const a = args as MutationArgsMap["updateFraming"];
        const loc = await locateRow<Record<string, SqlValue>>(db, "framing", a.id);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can update it.");
        const nextPrivate = a.private !== undefined ? a.private : Number(loc.row.private);
        const dst: Schema = nextPrivate === 1 ? "priv" : "main";
        invalidated.add("framing");
        invalidated.add("framingNode");
        invalidated.add("framingEdge");

        const updated: Record<string, SqlValue> = {
          ...loc.row,
          ...(a.name !== undefined ? { name: a.name } : {}),
          ...(a.description !== undefined ? { description: a.description } : {}),
          ...(a.defaultView !== undefined ? { defaultView: a.defaultView } : {}),
          private: nextPrivate,
          updatedAt: a.updatedAt,
        };

        if (loc.schema === dst) {
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(
              `UPDATE ${dst}.framing SET name = ?, description = ?, private = ?, defaultView = ?, updatedAt = ? WHERE id = ?`,
              [updated.name, updated.description, updated.private, updated.defaultView, updated.updatedAt, a.id],
            );
          });
          mergeHeads(allHeads, h);
        } else {
          const src = loc.schema;
          const nodes = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.framingNode WHERE framingId = ?`, [a.id]);
          const edges = await db.query<Record<string, SqlValue>>(`SELECT * FROM ${src}.framingEdge WHERE framingId = ?`, [a.id]);
          const { publishedHeads: dstHeads } = await db.withWriteTransaction(async (tx) => {
            await insertRowObject(tx, dst, "framing", updated, "INSERT OR REPLACE");
            for (const n of nodes) await insertRowObject(tx, dst, "framingNode", n, "INSERT OR REPLACE");
            for (const e of edges) await insertRowObject(tx, dst, "framingEdge", e, "INSERT OR REPLACE");
          });
          mergeHeads(allHeads, dstHeads);
          const { publishedHeads: srcHeads } = await db.withWriteTransaction(async (tx) => {
            await tx.exec(`DELETE FROM ${src}.framingEdge WHERE framingId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.framingNode WHERE framingId = ?`, [a.id]);
            await tx.exec(`DELETE FROM ${src}.framing WHERE id = ?`, [a.id]);
          });
          mergeHeads(allHeads, srcHeads);
        }
        break;
      }

      case "deleteFraming": {
        const a = args as MutationArgsMap["deleteFraming"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.id);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can delete it.");
        invalidated.add("framing");
        invalidated.add("framingNode");
        invalidated.add("framingEdge");

        for (const schema of ["main", "priv"] as const) {
          const hasWork =
            schema === loc.schema ||
            Boolean(await db.queryOne(`SELECT id FROM ${schema}.framingNode WHERE itemType = 'framing' AND itemId = ? LIMIT 1`, [a.id]));
          if (!hasWork) continue;
          const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
            const refNodes = await tx.query<{ id: string }>(
              `SELECT id FROM ${schema}.framingNode WHERE itemType = 'framing' AND itemId = ?`,
              [a.id],
            );
            for (const rn of refNodes) {
              await tx.exec(`DELETE FROM ${schema}.framingEdge WHERE sourceNodeId = ? OR targetNodeId = ?`, [rn.id, rn.id]);
              await tx.exec(`DELETE FROM ${schema}.framingNode WHERE id = ?`, [rn.id]);
            }
            if (schema === loc.schema) {
              await tx.exec(`DELETE FROM ${schema}.framingEdge WHERE framingId = ?`, [a.id]);
              await tx.exec(`DELETE FROM ${schema}.framingNode WHERE framingId = ?`, [a.id]);
              await tx.exec(`DELETE FROM ${schema}.framing WHERE id = ?`, [a.id]);
            }
          });
          mergeHeads(allHeads, h);
        }
        break;
      }

      case "addFramingNode": {
        const a = args as MutationArgsMap["addFramingNode"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.node.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can add nodes.");
        if (a.node.itemType === "framing" && a.node.itemId === a.node.framingId) {
          throw httpError(400, "A framing cannot contain itself.");
        }
        const targetTable = ITEM_KIND_PROFILES[a.node.itemType].table;
        const targetLoc = await locateRow(db, targetTable, a.node.itemId);
        if (!targetLoc) throw httpError(404, `The ${a.node.itemType} being placed no longer exists.`);

        invalidated.add("framing");
        invalidated.add("framingNode");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const dup = await tx.queryOne(
            `SELECT id FROM ${loc.schema}.framingNode WHERE framingId = ? AND itemType = ? AND itemId = ? LIMIT 1`,
            [a.node.framingId, a.node.itemType, a.node.itemId],
          );
          if (dup) throw httpError(409, "This item is already in the framing.");
          await tx.exec(
            `INSERT INTO ${loc.schema}.framingNode (id, framingId, itemType, itemId, x, y, width, height, position)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              a.node.id, a.node.framingId, a.node.itemType, a.node.itemId,
              a.node.x, a.node.y, a.node.width, a.node.height, a.node.position ?? 0,
            ],
          );
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [
            a.updatedAt, a.node.framingId,
          ]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "removeFramingNode": {
        const a = args as MutationArgsMap["removeFramingNode"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can remove nodes.");
        invalidated.add("framing");
        invalidated.add("framingNode");
        invalidated.add("framingEdge");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const node = await tx.queryOne<{ framingId: string }>(
            `SELECT framingId FROM ${loc.schema}.framingNode WHERE id = ?`,
            [a.id],
          );
          if (!node || node.framingId !== a.framingId) throw httpError(404, "Framing node not found.");
          await tx.exec(`DELETE FROM ${loc.schema}.framingEdge WHERE sourceNodeId = ? OR targetNodeId = ?`, [a.id, a.id]);
          await tx.exec(`DELETE FROM ${loc.schema}.framingNode WHERE id = ?`, [a.id]);
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [a.updatedAt, a.framingId]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "updateFramingNodes": {
        const a = args as MutationArgsMap["updateFramingNodes"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can move nodes.");
        invalidated.add("framing");
        invalidated.add("framingNode");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          for (const n of a.nodes) {
            const cur = await tx.queryOne<{ framingId: string }>(
              `SELECT framingId FROM ${loc.schema}.framingNode WHERE id = ?`,
              [n.id],
            );
            if (!cur || cur.framingId !== a.framingId) throw httpError(404, "Framing node not found.");
            const sets = ["x = ?", "y = ?"];
            const vals: SqlValue[] = [n.x, n.y];
            if (n.width !== undefined) {
              sets.push("width = ?");
              vals.push(n.width);
            }
            if (n.height !== undefined) {
              sets.push("height = ?");
              vals.push(n.height);
            }
            vals.push(n.id);
            await tx.exec(`UPDATE ${loc.schema}.framingNode SET ${sets.join(", ")} WHERE id = ?`, vals);
          }
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [a.updatedAt, a.framingId]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "reorderFramingNodes": {
        const a = args as MutationArgsMap["reorderFramingNodes"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can reorder nodes.");
        invalidated.add("framing");
        invalidated.add("framingNode");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const ownedRows = await tx.query<{ id: string }>(
            `SELECT id FROM ${loc.schema}.framingNode WHERE framingId = ?`,
            [a.framingId],
          );
          const owned = new Set(ownedRows.map((r) => r.id));
          for (const n of a.nodes) {
            if (!owned.has(n.id)) throw httpError(404, "Framing node not found.");
            await tx.exec(`UPDATE ${loc.schema}.framingNode SET position = ? WHERE id = ?`, [n.position, n.id]);
          }
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [a.updatedAt, a.framingId]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "createFramingEdge": {
        const a = args as MutationArgsMap["createFramingEdge"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.edge.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can connect nodes.");
        invalidated.add("framing");
        invalidated.add("framingEdge");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const srcNode = await tx.queryOne<{ framingId: string }>(`SELECT framingId FROM ${loc.schema}.framingNode WHERE id = ?`, [a.edge.sourceNodeId]);
          const tgtNode = await tx.queryOne<{ framingId: string }>(`SELECT framingId FROM ${loc.schema}.framingNode WHERE id = ?`, [a.edge.targetNodeId]);
          if (!srcNode || srcNode.framingId !== a.edge.framingId || !tgtNode || tgtNode.framingId !== a.edge.framingId) {
            throw httpError(400, "Both edge endpoints must belong to this framing.");
          }
          await tx.exec(
            `INSERT INTO ${loc.schema}.framingEdge (id, framingId, sourceNodeId, targetNodeId, label, sourceHandle, targetHandle, kind)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              a.edge.id, a.edge.framingId, a.edge.sourceNodeId, a.edge.targetNodeId,
              a.edge.label, a.edge.sourceHandle, a.edge.targetHandle, a.edge.kind,
            ],
          );
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [a.updatedAt, a.edge.framingId]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "updateFramingEdge": {
        const a = args as MutationArgsMap["updateFramingEdge"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can label edges.");
        invalidated.add("framing");
        invalidated.add("framingEdge");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const edge = await tx.queryOne<{ framingId: string }>(`SELECT framingId FROM ${loc.schema}.framingEdge WHERE id = ?`, [a.id]);
          if (!edge || edge.framingId !== a.framingId) throw httpError(404, "Framing edge not found.");
          await tx.exec(`UPDATE ${loc.schema}.framingEdge SET label = ? WHERE id = ?`, [a.label, a.id]);
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [a.updatedAt, a.framingId]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "deleteFramingEdge": {
        const a = args as MutationArgsMap["deleteFramingEdge"];
        const loc = await locateRow<{ authorId: string }>(db, "framing", a.framingId);
        if (!loc) throw httpError(404, "Framing not found.");
        if (loc.row.authorId !== actingUser.subject) throw httpError(403, "Only the framing author can delete edges.");
        invalidated.add("framing");
        invalidated.add("framingEdge");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          const edge = await tx.queryOne<{ framingId: string }>(`SELECT framingId FROM ${loc.schema}.framingEdge WHERE id = ?`, [a.id]);
          if (!edge || edge.framingId !== a.framingId) throw httpError(404, "Framing edge not found.");
          await tx.exec(`DELETE FROM ${loc.schema}.framingEdge WHERE id = ?`, [a.id]);
          await tx.exec(`UPDATE ${loc.schema}.framing SET updatedAt = ? WHERE id = ?`, [a.updatedAt, a.framingId]);
        });
        mergeHeads(allHeads, h);
        break;
      }

      case "importFraming": {
        const a = args as MutationArgsMap["importFraming"];
        for (const node of a.nodes) {
          if (node.itemType === "framing" && node.itemId === a.framing.id) {
            throw httpError(400, "A framing cannot contain itself.");
          }
        }
        const schema: Schema = a.framing.private === 1 ? "priv" : "main";
        invalidated.add("framing");
        invalidated.add("framingNode");
        invalidated.add("framingEdge");
        const { publishedHeads: h } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(
            `INSERT INTO ${schema}.framing (id, authorId, name, description, createdAt, updatedAt, private, defaultView)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              a.framing.id, actingUser.subject, a.framing.name, a.framing.description,
              a.framing.createdAt, a.framing.updatedAt, a.framing.private, a.framing.defaultView ?? "canvas",
            ],
          );
          for (let i = 0; i < a.nodes.length; i++) {
            const n = a.nodes[i];
            await tx.exec(
              `INSERT INTO ${schema}.framingNode (id, framingId, itemType, itemId, x, y, width, height, position)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [n.id, n.framingId, n.itemType, n.itemId, n.x, n.y, n.width, n.height, n.position ?? i],
            );
          }
          for (const e of a.edges) {
            await tx.exec(
              `INSERT INTO ${schema}.framingEdge (id, framingId, sourceNodeId, targetNodeId, label, sourceHandle, targetHandle, kind)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [e.id, e.framingId, e.sourceNodeId, e.targetNodeId, e.label, e.sourceHandle, e.targetHandle, e.kind],
            );
          }
        });
        mergeHeads(allHeads, h);
        break;
      }
    }

    return { result: null, publishedHeads: allHeads };
  });

  // Run post-commit side effects (R2 attachment cleanup, Mapbox/TMDB/OpenLibrary/iTunes enrichments)
  for (const task of postCommitTasks) {
    await task();
  }

  return {
    ok: true,
    heads: encodePublishedHeads(publishedHeads, canPublish(actingUser)),
    invalidatedTables: [...invalidated],
  };
}
