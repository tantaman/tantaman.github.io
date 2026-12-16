#!/usr/bin/env node
// Migrate `local-copy.db` (strictly read-only!) into Format v6 `sqlite-mvcc` R2 object stores
// under the `v6/` key prefix with native FTS/BM25 (`search_doc_fts`) and IVF vector (`search_doc_vec`):
//   - `.mvcc-r2/public/v6/`  (public content: posts, public thoughts/tasks/projects/framings, shared pastes)
//   - `.mvcc-r2/private/v6/` (private thoughts/tasks/projects/framings, unlisted pastes, paste revisions, clusters)
//
// Usage:
//   node scripts/migrate-local-to-mvcc.ts [--source local-copy.db] [--out .mvcc-r2] [--no-embed] [--upload]

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

import { FsR2Adapter } from "../server/db/fs-r2-adapter.ts";
import { MVCC_STORAGE_PREFIX } from "../server/db/storage-prefix.ts";
import {
  buildPasteSearchDoc,
  buildPostSearchDoc,
  buildThoughtSearchDoc,
  type SearchDocumentInput,
} from "../shared/search-docs.ts";
import { MvccDatabase, splitSqlStatements, type SqlValue } from "../src/db/mvcc-driver.ts";
import { computeSearchEmbeddings } from "./lib/backfill-embeddings.ts";
import { dirSizeBytes, swapPrefixedStore, uploadPrefixedToR2 } from "./lib/mvcc-migrate-utils.ts";

const args = process.argv.slice(2);
function argValue(flag: string, fallback: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}
const sourcePath = path.resolve(argValue("--source", "local-copy.db"));
const outDir = path.resolve(argValue("--out", ".mvcc-r2"));
const shouldUpload = args.includes("--upload");
const skipEmbed = args.includes("--no-embed");
const publicBucketName = argValue("--public-bucket", "tantaman-db-public");
const privateBucketName = argValue("--private-bucket", "tantaman-db-private");

const schemaSql = fs.readFileSync(path.resolve("schema/content.sql"), "utf8");
const wasmBytes = fs.readFileSync(path.resolve("src/db/wasm/sqlite_mvcc_lib.wasm"));
const wasmModule = new WebAssembly.Module(wasmBytes);

type RowObj = Record<string, SqlValue>;

function readTable(src: Database.Database, table: string): RowObj[] {
  const exists = src.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table);
  if (!exists) return [];
  return src.prepare(`SELECT * FROM "${table}"`).all() as RowObj[];
}

async function insertRowsInTx(
  tx: { exec(sql: string, params?: readonly SqlValue[]): Promise<number> },
  schema: "main" | "priv",
  table: string,
  cols: readonly string[],
  rows: readonly RowObj[],
): Promise<void> {
  if (rows.length === 0) return;
  const colList = cols.map((c) => `"${c}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const sql = `INSERT INTO ${schema}."${table}" (${colList}) VALUES (${placeholders})`;
  for (const row of rows) {
    const vals = cols.map((c) => (row[c] === undefined ? null : row[c]));
    await tx.exec(sql, vals);
  }
}

function searchDocsToRows(
  docs: readonly SearchDocumentInput[],
  embeddings: ReadonlyMap<string, Uint8Array>,
): { docRows: RowObj[]; metaRows: RowObj[] } {
  const docRows: RowObj[] = [];
  const metaRows: RowObj[] = [];
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    const docId = i + 1;
    docRows.push({
      docId,
      id: d.id,
      itemKind: d.itemKind,
      itemId: d.itemId,
      title: d.title,
      meta: d.meta,
      body: d.body,
      rank: d.rank,
      contentRevision: d.contentRevision,
      embedding: embeddings.get(d.id) ?? null,
    });
    metaRows.push({
      docId,
      id: d.id,
      itemKind: d.itemKind,
      itemId: d.itemId,
      title: d.title,
      subtitle: d.subtitle,
      date: d.date,
      timestamp: d.rank,
      color: d.color,
      language: d.language,
      snippetFallback: d.snippetFallback,
    });
  }
  return { docRows, metaRows };
}

async function main() {
  console.log(`Reading source snapshot (read-only): ${sourcePath}`);
  const src = new Database(sourcePath, { readonly: true, fileMustExist: true });

  // 1. Read all source tables into memory.
  const authors = readTable(src, "author");
  const posts = readTable(src, "post");
  const postAuthors = readTable(src, "postAuthor");
  const postFacets = readTable(src, "postFacet");
  const postComments = readTable(src, "postComment");
  const amplifications = readTable(src, "amplification");

  const thoughts = readTable(src, "thought");
  const thoughtHistories = readTable(src, "thoughtHistory");
  const thoughtAttachments = readTable(src, "thoughtAttachment");
  const tags = readTable(src, "tag");
  const thoughtTags = readTable(src, "thoughtTag");
  const thoughtEdges = readTable(src, "thoughtEdge");

  const projects = readTable(src, "project");
  const projectActivities = readTable(src, "projectActivity");
  const projectAttachments = readTable(src, "projectAttachment");
  const projectComments = readTable(src, "projectComment");
  const projectItems = readTable(src, "projectItem");

  const tasks = readTable(src, "task");
  const taskDependencies = readTable(src, "taskDependency");
  const events = readTable(src, "event");
  const questions = readTable(src, "question");
  const locations = readTable(src, "location");
  const books = readTable(src, "book");
  const movies = readTable(src, "movie");
  const thoughtMovies = readTable(src, "thoughtMovie");
  const albums = readTable(src, "album");
  const thoughtAlbums = readTable(src, "thoughtAlbum");
  const bookmarks = readTable(src, "bookmark");
  const thoughtBookmarks = readTable(src, "thoughtBookmark");

  const framings = readTable(src, "framing");
  const framingNodes = readTable(src, "framingNode");
  const framingEdges = readTable(src, "framingEdge");

  const clusters = readTable(src, "cluster");
  const clusterMemberships = readTable(src, "clusterMembership");

  const pastes = readTable(src, "paste");
  const pasteAttachments = readTable(src, "pasteAttachment");
  const pasteFiles = readTable(src, "pasteFile");
  const pasteRevisions = readTable(src, "pasteRevision");
  const pasteComments = readTable(src, "pasteComment");

  src.close();

  // 2. Partition rows cleanly into `public` and `private` sets.
  const pubThoughtIds = new Set(thoughts.filter((r) => Number(r.private) === 0).map((r) => String(r.id)));
  const pubProjectIds = new Set(projects.filter((r) => Number(r.private) === 0).map((r) => String(r.id)));
  const pubTaskIds = new Set(tasks.filter((r) => Number(r.private) === 0).map((r) => String(r.id)));
  const pubFramingIds = new Set(framings.filter((r) => Number(r.private) === 0).map((r) => String(r.id)));
  const pubPasteIds = new Set(pastes.filter((r) => Number(r.shared) === 1).map((r) => String(r.id)));

  const splitBy = <T extends RowObj>(rows: T[], pred: (r: T) => boolean): [T[], T[]] => {
    const pub: T[] = [];
    const priv: T[] = [];
    for (const r of rows) (pred(r) ? pub : priv).push(r);
    return [pub, priv];
  };

  const [pubThoughts, privThoughts] = splitBy(thoughts, (r) => pubThoughtIds.has(String(r.id)));
  const [pubThoughtHist, privThoughtHist] = splitBy(thoughtHistories, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubThoughtAtt, privThoughtAtt] = splitBy(thoughtAttachments, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubThoughtTag, privThoughtTag] = splitBy(thoughtTags, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubThoughtEdge, privThoughtEdge] = splitBy(
    thoughtEdges,
    (r) => pubThoughtIds.has(String(r.sourceId)) && pubThoughtIds.has(String(r.targetId)),
  );

  const [pubProjects, privProjects] = splitBy(projects, (r) => pubProjectIds.has(String(r.id)));
  const [pubProjAct, privProjAct] = splitBy(projectActivities, (r) => pubProjectIds.has(String(r.projectId)));
  const [pubProjAtt, privProjAtt] = splitBy(projectAttachments, (r) => pubProjectIds.has(String(r.projectId)));
  const [pubProjCom, privProjCom] = splitBy(projectComments, (r) => pubProjectIds.has(String(r.projectId)));
  const [pubProjItem, privProjItem] = splitBy(projectItems, (r) => pubProjectIds.has(String(r.projectId)));

  const [pubTasks, privTasks] = splitBy(tasks, (r) => pubTaskIds.has(String(r.id)));
  const [pubTaskDep, privTaskDep] = splitBy(
    taskDependencies,
    (r) => pubTaskIds.has(String(r.blockerTaskId)) && pubTaskIds.has(String(r.blockedTaskId)),
  );

  const [pubEvents, privEvents] = splitBy(events, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubQuestions, privQuestions] = splitBy(questions, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubLocations, privLocations] = splitBy(locations, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubBooks, privBooks] = splitBy(books, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubThoughtMovies, privThoughtMovies] = splitBy(thoughtMovies, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubThoughtAlbums, privThoughtAlbums] = splitBy(thoughtAlbums, (r) => pubThoughtIds.has(String(r.thoughtId)));
  const [pubThoughtBookmarks, privThoughtBookmarks] = splitBy(thoughtBookmarks, (r) => pubThoughtIds.has(String(r.thoughtId)));

  const [pubFramings, privFramings] = splitBy(framings, (r) => pubFramingIds.has(String(r.id)));
  const [pubFramingNodes, privFramingNodes] = splitBy(framingNodes, (r) => pubFramingIds.has(String(r.framingId)));
  const [pubFramingEdges, privFramingEdges] = splitBy(framingEdges, (r) => pubFramingIds.has(String(r.framingId)));

  const [pubPastes, privPastes] = splitBy(pastes, (r) => pubPasteIds.has(String(r.id)));
  const [pubPasteAtt, privPasteAtt] = splitBy(pasteAttachments, (r) => pubPasteIds.has(String(r.pasteId)));
  const [pubPasteCom, privPasteCom] = splitBy(pasteComments, (r) => pubPasteIds.has(String(r.pasteId)));

  const pubTagRefIds = new Set(pubThoughtTag.map((r) => String(r.tagId)));
  const privTagRefIds = new Set(privThoughtTag.map((r) => String(r.tagId)));
  const pubTags = tags.filter((r) => pubTagRefIds.has(String(r.id)));
  const privTags = tags.filter((r) => privTagRefIds.has(String(r.id)) || !pubTagRefIds.has(String(r.id)));

  const pubMovieRefIds = new Set([
    ...pubThoughtMovies.map((r) => String(r.movieId)),
    ...pubFramingNodes.filter((n) => n.itemType === "movie").map((n) => String(n.itemId)),
  ]);
  const privMovieRefIds = new Set([
    ...privThoughtMovies.map((r) => String(r.movieId)),
    ...privFramingNodes.filter((n) => n.itemType === "movie").map((n) => String(n.itemId)),
  ]);
  const pubMovies = movies.filter((r) => pubMovieRefIds.has(String(r.id)));
  const privMovies = movies.filter((r) => privMovieRefIds.has(String(r.id)) || !pubMovieRefIds.has(String(r.id)));

  const pubAlbumRefIds = new Set([
    ...pubThoughtAlbums.map((r) => String(r.albumId)),
    ...pubFramingNodes.filter((n) => n.itemType === "album").map((n) => String(n.itemId)),
  ]);
  const privAlbumRefIds = new Set([
    ...privThoughtAlbums.map((r) => String(r.albumId)),
    ...privFramingNodes.filter((n) => n.itemType === "album").map((n) => String(n.itemId)),
  ]);
  const pubAlbums = albums.filter((r) => pubAlbumRefIds.has(String(r.id)));
  const privAlbums = albums.filter((r) => privAlbumRefIds.has(String(r.id)) || !pubAlbumRefIds.has(String(r.id)));

  const pubBookmarkRefIds = new Set([
    ...pubThoughtBookmarks.map((r) => String(r.bookmarkId)),
    ...pubFramingNodes.filter((n) => n.itemType === "bookmark").map((n) => String(n.itemId)),
  ]);
  const privBookmarkRefIds = new Set([
    ...privThoughtBookmarks.map((r) => String(r.bookmarkId)),
    ...privFramingNodes.filter((n) => n.itemType === "bookmark").map((n) => String(n.itemId)),
  ]);
  const pubBookmarks = bookmarks.filter((r) => pubBookmarkRefIds.has(String(r.id)));
  const privBookmarks = bookmarks.filter((r) => privBookmarkRefIds.has(String(r.id)) || !pubBookmarkRefIds.has(String(r.id)));

  const pubPasteFileKeys = new Set(pubPasteAtt.map((r) => String(r.storageKey)));
  const privPasteFileKeys = new Set(privPasteAtt.map((r) => String(r.storageKey)));
  const pubPasteFiles = pasteFiles.filter((r) => pubPasteFileKeys.has(String(r.id)) && r.state === "active");
  const privPasteFiles = pasteFiles.filter((r) => privPasteFileKeys.has(String(r.id)) || !pubPasteFileKeys.has(String(r.id)) || r.state !== "active");

  // Build `searchDocument` inputs for public & private DBs
  const pubSearchDocs: SearchDocumentInput[] = [
    ...posts.map((p) =>
      buildPostSearchDoc({
        id: String(p.id),
        title: String(p.title ?? ""),
        date: p.date != null ? String(p.date) : null,
        color: p.color != null ? String(p.color) : null,
        description: p.description != null ? String(p.description) : "",
        thesis: p.thesis != null ? String(p.thesis) : null,
        tags: p.tags != null ? String(p.tags) : "[]",
        concern: p.concern != null ? String(p.concern) : "[]",
        body: String(p.body ?? ""),
        publishedAt: Number(p.publishedAt ?? 0),
        contentRevision: p.contentRevision != null ? String(p.contentRevision) : "",
      }),
    ),
    ...pubThoughts.map((t) =>
      buildThoughtSearchDoc({
        id: String(t.id),
        body: String(t.body ?? ""),
        createdAt: Number(t.createdAt ?? 0),
        color: t.color != null ? String(t.color) : null,
        contentRevision: t.contentRevision != null ? String(t.contentRevision) : "",
      }),
    ),
    ...pubPastes.map((p) =>
      buildPasteSearchDoc({
        id: String(p.id),
        title: p.title != null ? String(p.title) : null,
        excerpt: p.excerpt != null ? String(p.excerpt) : "",
        language: p.language != null ? String(p.language) : "",
        body: String(p.body ?? ""),
        shared: Number(p.shared ?? 0),
        sharedAt: p.sharedAt != null ? Number(p.sharedAt) : null,
        createdAt: Number(p.createdAt ?? 0),
        updatedAt: p.updatedAt != null ? Number(p.updatedAt) : null,
        contentRevision: p.contentRevision != null ? String(p.contentRevision) : "",
      }),
    ),
  ];

  const privSearchDocs: SearchDocumentInput[] = [
    ...privThoughts.map((t) =>
      buildThoughtSearchDoc({
        id: String(t.id),
        body: String(t.body ?? ""),
        createdAt: Number(t.createdAt ?? 0),
        color: t.color != null ? String(t.color) : null,
        contentRevision: t.contentRevision != null ? String(t.contentRevision) : "",
      }),
    ),
    ...privPastes.map((p) =>
      buildPasteSearchDoc({
        id: String(p.id),
        title: p.title != null ? String(p.title) : null,
        excerpt: p.excerpt != null ? String(p.excerpt) : "",
        language: p.language != null ? String(p.language) : "",
        body: String(p.body ?? ""),
        shared: Number(p.shared ?? 0),
        sharedAt: p.sharedAt != null ? Number(p.sharedAt) : null,
        createdAt: Number(p.createdAt ?? 0),
        updatedAt: p.updatedAt != null ? Number(p.updatedAt) : null,
        contentRevision: p.contentRevision != null ? String(p.contentRevision) : "",
      }),
    ),
  ];

  console.log("Resolving semantic search embeddings...");
  const allEmbeddings = await computeSearchEmbeddings([...pubSearchDocs, ...privSearchDocs], { skipEmbed });
  const { docRows: pubSearchRows, metaRows: pubMetaRows } = searchDocsToRows(pubSearchDocs, allEmbeddings);
  const { docRows: privSearchRows, metaRows: privMetaRows } = searchDocsToRows(privSearchDocs, allEmbeddings);
  const pubEmbeddedCount = pubSearchRows.filter((r) => r.embedding !== null).length;
  const privEmbeddedCount = privSearchRows.filter((r) => r.embedding !== null).length;

  // 3. Stage into a fresh temp directory and populate BOTH `public` and `private` in Format v6!
  const tmpDir = `${outDir}.staging.${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const adapter = new FsR2Adapter(tmpDir, MVCC_STORAGE_PREFIX);
  const db = new MvccDatabase({
    wasmModule,
    adapter,
    allowRemoteWrites: true,
    maxCachedChunks: 512,
    maxConcurrency: 8,
  });

  try {
    console.log(`Initializing public and private Format v6 sqlite-mvcc databases (prefix "${MVCC_STORAGE_PREFIX}")...`);
    const ddlStmts = splitSqlStatements(schemaSql);

    await db.open("s3://public");
    await db.withWriteTransaction(async (tx) => {
      for (const stmt of ddlStmts) await tx.exec(stmt);
    });

    const privInit = new MvccDatabase({
      wasmModule,
      adapter,
      allowRemoteWrites: true,
      maxCachedChunks: 512,
      maxConcurrency: 8,
    });
    await privInit.open("s3://private");
    await privInit.withWriteTransaction(async (tx) => {
      for (const stmt of ddlStmts) await tx.exec(stmt);
    });
    privInit.close();

    await db.attach("s3://private", "priv");

    const postMetaCols = [
      "id", "title", "date", "publishedAt", "description", "tags", "concern", "author",
      "form", "kind", "image", "cardImage", "pinned", "readingMinutes", "color",
      "contentRevision", "colorRevision", "colorProjectionVersion", "colorStatus", "thesis",
    ];
    const postBodyCols = ["id", "html", "body"];
    const pasteMetaCols = [
      "id", "authorId", "language", "title", "createdAt", "parentId",
      "shared", "sharedAt", "excerpt", "contentRevision", "updatedAt",
    ];
    const pasteBodyCols = ["id", "body"];

    const thoughtCols = ["id", "authorId", "body", "bodyHash", "createdAt", "updatedAt", "version", "parentId", "color", "private", "contentRevision", "colorRevision", "colorProjectionVersion", "colorStatus"];
    const thoughtHistCols = ["id", "thoughtId", "version", "body", "bodyHash", "writtenAt", "replacedAt"];
    const thoughtAttCols = ["id", "thoughtId", "storageKey", "mediaType", "fileName", "createdAt", "position"];
    const tagCols = ["id", "name", "normalizedName"];
    const thoughtTagCols = ["id", "thoughtId", "tagId", "position"];
    const thoughtEdgeCols = ["id", "sourceId", "targetId", "kind", "createdAt"];
    const projectCols = ["id", "thoughtId", "authorId", "title", "description", "status", "createdAt", "archivedAt", "private"];
    const projActCols = ["id", "projectId", "kind", "detail", "createdAt"];
    const projAttCols = ["id", "projectId", "storageKey", "mediaType", "fileName", "createdAt", "position"];
    const projComCols = ["id", "projectId", "authorId", "parentId", "body", "createdAt", "updatedAt"];
    const projItemCols = ["id", "projectId", "itemType", "itemId", "role", "position", "addedAt"];
    const taskCols = ["id", "thoughtId", "projectId", "title", "description", "createdAt", "completedAt", "deprioritizedAt", "position", "private"];
    const taskDepCols = ["id", "blockerTaskId", "blockedTaskId", "createdAt"];
    const eventCols = ["id", "thoughtId", "title", "description", "dateText", "dateEpoch", "createdAt"];
    const questionCols = ["id", "thoughtId", "title", "description", "createdAt", "answeredAt"];
    const locationCols = ["id", "thoughtId", "title", "description", "latitude", "longitude", "resolvedName", "sourceRevision", "resolutionRevision", "resolutionStatus", "createdAt"];
    const bookCols = ["id", "thoughtId", "title", "description", "coverUrl", "author", "year", "openLibraryKey", "metadataStatus", "metadataProjectionVersion", "createdAt"];
    const movieCols = ["id", "title", "normalizedTitle", "description", "posterUrl", "year", "tmdbId", "voteAverage", "voteCount", "metadataStatus", "metadataProjectionVersion", "createdAt"];
    const thoughtMovieCols = ["id", "thoughtId", "movieId", "description", "createdAt"];
    const albumCols = ["id", "title", "normalizedTitle", "artist", "year", "coverUrl", "itunesId", "genre", "metadataStatus", "metadataProjectionVersion", "createdAt"];
    const thoughtAlbumCols = ["id", "thoughtId", "albumId", "description", "createdAt"];
    const bookmarkCols = ["id", "url", "title", "imageUrl", "description", "siteName", "metadataStatus", "metadataProjectionVersion", "createdAt"];
    const thoughtBookmarkCols = ["id", "thoughtId", "bookmarkId", "createdAt"];
    const framingCols = ["id", "authorId", "name", "description", "createdAt", "updatedAt", "private", "defaultView"];
    const framingNodeCols = ["id", "framingId", "itemType", "itemId", "x", "y", "width", "height", "position"];
    const framingEdgeCols = ["id", "framingId", "sourceNodeId", "targetNodeId", "label", "sourceHandle", "targetHandle", "kind"];
    const pasteAttCols = ["id", "pasteId", "storageKey", "mediaType", "fileName", "createdAt", "position", "size"];
    const pasteFileCols = ["id", "fileName", "mediaType", "size", "createdAt", "state"];
    const pasteRevCols = ["id", "pasteId", "body", "language", "title", "excerpt", "savedAt", "authorId"];
    const pasteComCols = ["id", "pasteId", "authorId", "authorName", "parentId", "body", "createdAt", "deletedAt", "anchorQuote", "anchorPrefix", "anchorSuffix", "anchorStart"];
    const clusterCols = ["id", "label", "size", "projectionVersion", "createdAt", "updatedAt"];
    const clusterMemCols = ["id", "itemKind", "itemId", "clusterId", "rank", "distance", "title", "preview", "projectionVersion"];
    const searchDocCols = ["docId", "id", "itemKind", "itemId", "title", "meta", "body", "rank", "contentRevision", "embedding"];
    const searchMetaCols = ["docId", "id", "itemKind", "itemId", "title", "subtitle", "date", "timestamp", "color", "language", "snippetFallback"];

    console.log("Writing PUBLIC database (single bulk transaction)...");
    await db.withWriteTransaction(async (tx) => {
      await insertRowsInTx(tx, "main", "author", ["id", "displayName", "glyph", "color"], authors);
      await insertRowsInTx(tx, "main", "post", postMetaCols, posts);
      await insertRowsInTx(tx, "main", "postBody", postBodyCols, posts);
      await insertRowsInTx(tx, "main", "postAuthor", ["id", "postId", "authorId", "position"], postAuthors);
      await insertRowsInTx(tx, "main", "postFacet", ["id", "postId", "facet", "value", "position"], postFacets);
      await insertRowsInTx(tx, "main", "postComment", ["id", "postId", "authorId", "authorName", "parentId", "body", "createdAt", "deletedAt"], postComments);
      await insertRowsInTx(tx, "main", "amplification", ["id", "url", "source", "note", "title", "imageUrl", "description", "siteName", "metadataStatus", "metadataProjectionVersion", "createdAt"], amplifications);
      await insertRowsInTx(tx, "main", "thought", thoughtCols, pubThoughts);
      await insertRowsInTx(tx, "main", "thoughtHistory", thoughtHistCols, pubThoughtHist);
      await insertRowsInTx(tx, "main", "thoughtAttachment", thoughtAttCols, pubThoughtAtt);
      await insertRowsInTx(tx, "main", "tag", tagCols, pubTags);
      await insertRowsInTx(tx, "main", "thoughtTag", thoughtTagCols, pubThoughtTag);
      await insertRowsInTx(tx, "main", "thoughtEdge", thoughtEdgeCols, pubThoughtEdge);
      await insertRowsInTx(tx, "main", "project", projectCols, pubProjects);
      await insertRowsInTx(tx, "main", "projectActivity", projActCols, pubProjAct);
      await insertRowsInTx(tx, "main", "projectAttachment", projAttCols, pubProjAtt);
      await insertRowsInTx(tx, "main", "projectComment", projComCols, pubProjCom);
      await insertRowsInTx(tx, "main", "projectItem", projItemCols, pubProjItem);
      await insertRowsInTx(tx, "main", "task", taskCols, pubTasks);
      await insertRowsInTx(tx, "main", "taskDependency", taskDepCols, pubTaskDep);
      await insertRowsInTx(tx, "main", "event", eventCols, pubEvents);
      await insertRowsInTx(tx, "main", "question", questionCols, pubQuestions);
      await insertRowsInTx(tx, "main", "location", locationCols, pubLocations);
      await insertRowsInTx(tx, "main", "book", bookCols, pubBooks);
      await insertRowsInTx(tx, "main", "movie", movieCols, pubMovies);
      await insertRowsInTx(tx, "main", "thoughtMovie", thoughtMovieCols, pubThoughtMovies);
      await insertRowsInTx(tx, "main", "album", albumCols, pubAlbums);
      await insertRowsInTx(tx, "main", "thoughtAlbum", thoughtAlbumCols, pubThoughtAlbums);
      await insertRowsInTx(tx, "main", "bookmark", bookmarkCols, pubBookmarks);
      await insertRowsInTx(tx, "main", "thoughtBookmark", thoughtBookmarkCols, pubThoughtBookmarks);
      await insertRowsInTx(tx, "main", "framing", framingCols, pubFramings);
      await insertRowsInTx(tx, "main", "framingNode", framingNodeCols, pubFramingNodes);
      await insertRowsInTx(tx, "main", "framingEdge", framingEdgeCols, pubFramingEdges);
      await insertRowsInTx(tx, "main", "paste", pasteMetaCols, pubPastes);
      await insertRowsInTx(tx, "main", "pasteBody", pasteBodyCols, pubPastes);
      await insertRowsInTx(tx, "main", "pasteAttachment", pasteAttCols, pubPasteAtt);
      await insertRowsInTx(tx, "main", "pasteFile", pasteFileCols, pubPasteFiles);
      await insertRowsInTx(tx, "main", "pasteComment", pasteComCols, pubPasteCom);
      await insertRowsInTx(tx, "main", "searchDocument", searchDocCols, pubSearchRows);
      await insertRowsInTx(tx, "main", "searchMeta", searchMetaCols, pubMetaRows);
    });

    console.log("Writing PRIVATE database (single bulk transaction)...");
    await db.withWriteTransaction(async (tx) => {
      await insertRowsInTx(tx, "priv", "thought", thoughtCols, privThoughts);
      await insertRowsInTx(tx, "priv", "thoughtHistory", thoughtHistCols, privThoughtHist);
      await insertRowsInTx(tx, "priv", "thoughtAttachment", thoughtAttCols, privThoughtAtt);
      await insertRowsInTx(tx, "priv", "tag", tagCols, privTags);
      await insertRowsInTx(tx, "priv", "thoughtTag", thoughtTagCols, privThoughtTag);
      await insertRowsInTx(tx, "priv", "thoughtEdge", thoughtEdgeCols, privThoughtEdge);
      await insertRowsInTx(tx, "priv", "project", projectCols, privProjects);
      await insertRowsInTx(tx, "priv", "projectActivity", projActCols, privProjAct);
      await insertRowsInTx(tx, "priv", "projectAttachment", projAttCols, privProjAtt);
      await insertRowsInTx(tx, "priv", "projectComment", projComCols, privProjCom);
      await insertRowsInTx(tx, "priv", "projectItem", projItemCols, privProjItem);
      await insertRowsInTx(tx, "priv", "task", taskCols, privTasks);
      await insertRowsInTx(tx, "priv", "taskDependency", taskDepCols, privTaskDep);
      await insertRowsInTx(tx, "priv", "event", eventCols, privEvents);
      await insertRowsInTx(tx, "priv", "question", questionCols, privQuestions);
      await insertRowsInTx(tx, "priv", "location", locationCols, privLocations);
      await insertRowsInTx(tx, "priv", "book", bookCols, privBooks);
      await insertRowsInTx(tx, "priv", "movie", movieCols, privMovies);
      await insertRowsInTx(tx, "priv", "thoughtMovie", thoughtMovieCols, privThoughtMovies);
      await insertRowsInTx(tx, "priv", "album", albumCols, privAlbums);
      await insertRowsInTx(tx, "priv", "thoughtAlbum", thoughtAlbumCols, privThoughtAlbums);
      await insertRowsInTx(tx, "priv", "bookmark", bookmarkCols, privBookmarks);
      await insertRowsInTx(tx, "priv", "thoughtBookmark", thoughtBookmarkCols, privThoughtBookmarks);
      await insertRowsInTx(tx, "priv", "framing", framingCols, privFramings);
      await insertRowsInTx(tx, "priv", "framingNode", framingNodeCols, privFramingNodes);
      await insertRowsInTx(tx, "priv", "framingEdge", framingEdgeCols, privFramingEdges);
      await insertRowsInTx(tx, "priv", "cluster", clusterCols, clusters);
      await insertRowsInTx(tx, "priv", "clusterMembership", clusterMemCols, clusterMemberships);
      await insertRowsInTx(tx, "priv", "paste", pasteMetaCols, privPastes);
      await insertRowsInTx(tx, "priv", "pasteBody", pasteBodyCols, privPastes);
      await insertRowsInTx(tx, "priv", "pasteAttachment", pasteAttCols, privPasteAtt);
      await insertRowsInTx(tx, "priv", "pasteFile", pasteFileCols, privPasteFiles);
      await insertRowsInTx(tx, "priv", "pasteRevision", pasteRevCols, pasteRevisions);
      await insertRowsInTx(tx, "priv", "pasteComment", pasteComCols, privPasteCom);
      await insertRowsInTx(tx, "priv", "searchDocument", searchDocCols, privSearchRows);
      await insertRowsInTx(tx, "priv", "searchMeta", searchMetaCols, privMetaRows);
    });

    console.log("Optimizing Block-Max WAND FTS & compacting IVF vector indexes...");
    await db.exec(`PRAGMA main.fts_optimize('search_doc_fts')`);
    await db.exec(`PRAGMA priv.fts_optimize('search_doc_fts')`);
    if (pubEmbeddedCount > 0) await db.exec(`PRAGMA main.vec_compact('search_doc_vec')`);
    if (privEmbeddedCount > 0) await db.exec(`PRAGMA priv.vec_compact('search_doc_vec')`);

    console.log("Garbage-collecting obsolete segments...");
    const pubDeleted = await db.gcObjects("main", false, 0n);
    const privDeleted = await db.gcObjects("priv", false, 0n);
    console.log(`  Obsolete segments deleted: public=${pubDeleted}, private=${privDeleted}`);

    db.close();

    // 4. Cold verification pass: verify row parity, FTS/vector searchability, and ZERO private leakage!
    console.log("Running cold verification & privacy-leak checks...");
    const verify = new MvccDatabase({
      wasmModule,
      adapter: new FsR2Adapter(tmpDir, MVCC_STORAGE_PREFIX),
      allowRemoteWrites: false,
      maxCachedChunks: 512,
    });
    await verify.open("s3://public");
    await verify.attach("s3://private", "priv");

    const count = async (sql: string) => Number((await verify.queryOne<{ n: number }>(sql))?.n ?? -1);

    // Zero private leakage checks in PUBLIC DB
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.thought WHERE private != 0`), 0, "LEAK: private thought in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.task WHERE private != 0`), 0, "LEAK: private task in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.project WHERE private != 0`), 0, "LEAK: private project in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.framing WHERE private != 0`), 0, "LEAK: private framing in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.paste WHERE shared != 1`), 0, "LEAK: unlisted paste in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.pasteRevision`), 0, "LEAK: pasteRevision in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.cluster`), 0, "LEAK: cluster in public DB!");
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.clusterMembership`), 0, "LEAK: clusterMembership in public DB!");

    // Exact row count parity checks
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.post`), posts.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.postBody`), posts.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.postComment`), postComments.length);
    assert.equal((await count(`SELECT COUNT(*) AS n FROM main.thought`)) + (await count(`SELECT COUNT(*) AS n FROM priv.thought`)), thoughts.length);
    assert.equal((await count(`SELECT COUNT(*) AS n FROM main.paste`)) + (await count(`SELECT COUNT(*) AS n FROM priv.paste`)), pastes.length);
    assert.equal((await count(`SELECT COUNT(*) AS n FROM main.pasteBody`)) + (await count(`SELECT COUNT(*) AS n FROM priv.pasteBody`)), pastes.length);
    assert.equal((await count(`SELECT COUNT(*) AS n FROM main.framing`)) + (await count(`SELECT COUNT(*) AS n FROM priv.framing`)), framings.length);
    assert.equal((await count(`SELECT COUNT(*) AS n FROM main.task`)) + (await count(`SELECT COUNT(*) AS n FROM priv.task`)), tasks.length);
    assert.equal((await count(`SELECT COUNT(*) AS n FROM main.project`)) + (await count(`SELECT COUNT(*) AS n FROM priv.project`)), projects.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.pasteRevision`), pasteRevisions.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.cluster`), clusters.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.clusterMembership`), clusterMemberships.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.searchDocument`), pubSearchRows.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.searchDocument`), privSearchRows.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM main.searchMeta`), pubMetaRows.length);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.searchMeta`), privMetaRows.length);

    // Smoke-verify FTS index works cold
    if (posts.length > 0) {
      const ftsHits = await verify.query<{ id: string }>(
        `SELECT id FROM main.searchDocument WHERE fts_match('main.search_doc_fts', 'the OR software OR power OR time', 5) LIMIT 5`,
      );
      assert.ok(ftsHits.length > 0, "Cold FTS search returned 0 hits on populated corpus!");
    }

    verify.close();

    // Swap staged `v6/` subdirs into final outDir atomically (preserves any legacy v5 files alongside).
    swapPrefixedStore(tmpDir, outDir, MVCC_STORAGE_PREFIX);

    const pubSize = dirSizeBytes(path.join(outDir, "public", MVCC_STORAGE_PREFIX));
    const privSize = dirSizeBytes(path.join(outDir, "private", MVCC_STORAGE_PREFIX));
    console.log("");
    console.log("Format v6 migration & verification PASSED!");
    console.log(
      `  Public DB  : ${posts.length} posts, ${pubThoughts.length} thoughts, ${pubPastes.length} shared pastes, ` +
        `${pubFramings.length} framings, ${pubSearchRows.length} searchDocs (${pubEmbeddedCount} embedded)`,
    );
    console.log(`               ${pubSize.files} files, ${(pubSize.bytes / (1024 * 1024)).toFixed(2)} MiB in ${path.join(outDir, "public", MVCC_STORAGE_PREFIX)}`);
    console.log(
      `  Private DB : ${privThoughts.length} thoughts, ${privPastes.length} unlisted pastes, ${pasteRevisions.length} revisions, ` +
        `${privFramings.length} framings, ${clusterMemberships.length} clusterMemberships, ${privSearchRows.length} searchDocs (${privEmbeddedCount} embedded)`,
    );
    console.log(`               ${privSize.files} files, ${(privSize.bytes / (1024 * 1024)).toFixed(2)} MiB in ${path.join(outDir, "private", MVCC_STORAGE_PREFIX)}`);

    if (shouldUpload) {
      uploadPrefixedToR2(outDir, publicBucketName, privateBucketName, MVCC_STORAGE_PREFIX);
    }
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
