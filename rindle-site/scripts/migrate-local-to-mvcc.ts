#!/usr/bin/env node
// Migrate `local-copy.db` (strictly read-only!) into two `sqlite-mvcc` R2 object stores:
//   - `.mvcc-r2/public/`  (public content: posts, public thoughts/tasks/projects/framings, shared pastes)
//   - `.mvcc-r2/private/` (private thoughts/tasks/projects/framings, unlisted pastes, paste revisions, clusters)
//
// Usage:
//   node scripts/migrate-local-to-mvcc.ts [--source local-copy.db] [--out .mvcc-r2] [--upload]

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

import { FsR2Adapter } from "../server/db/fs-r2-adapter.ts";
import { MvccDatabase, type SqlValue } from "../src/db/mvcc-driver.ts";
import { extractSearchTokens, searchTokenId, type SearchItemKind } from "../shared/search-tokens.ts";

const args = process.argv.slice(2);
function argValue(flag: string, fallback: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}
const sourcePath = path.resolve(argValue("--source", "local-copy.db"));
const outDir = path.resolve(argValue("--out", ".mvcc-r2"));
const shouldUpload = args.includes("--upload");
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

function dirSizeBytes(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return { files, bytes };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = dirSizeBytes(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files++;
      bytes += fs.statSync(full).size;
    }
  }
  return { files, bytes };
}

function listFilesRecursive(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

async function main() {
  console.log(`Reading source snapshot (read-only): ${sourcePath}`);
  const src = new Database(sourcePath, { readonly: true, fileMustExist: true });

  // 1. Read all source tables into memory (total dataset is ~14 MB).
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

  // Shared normalized entity tables: place in `public` iff referenced by a public link or public framing node;
  // place in `private` iff referenced by a private link/node (or unreferenced so no data is lost).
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

  // Build searchToken rows for public and private DBs
  function buildSearchTokens(
    items: ReadonlyArray<{ kind: SearchItemKind; id: string; texts: Array<string | null | undefined>; rank: number }>,
  ): RowObj[] {
    const out: RowObj[] = [];
    for (const item of items) {
      const tokens = extractSearchTokens(...item.texts);
      for (const token of tokens) {
        out.push({
          id: searchTokenId(item.kind, item.id, token),
          token,
          itemKind: item.kind,
          itemId: item.id,
          rank: item.rank,
        });
      }
    }
    return out;
  }

  const pubSearchTokens = buildSearchTokens([
    ...posts.map((p) => ({
      kind: "post" as const,
      id: String(p.id),
      texts: [String(p.title ?? ""), String(p.description ?? ""), String(p.body ?? ""), String(p.tags ?? ""), String(p.concern ?? "")],
      rank: Number(p.publishedAt ?? 0),
    })),
    ...pubThoughts.map((t) => ({
      kind: "thought" as const,
      id: String(t.id),
      texts: [String(t.body ?? "")],
      rank: Number(t.createdAt ?? 0),
    })),
    ...pubPastes.map((p) => ({
      kind: "paste" as const,
      id: String(p.id),
      texts: [String(p.title ?? ""), String(p.body ?? ""), String(p.excerpt ?? ""), String(p.language ?? "")],
      rank: Number(p.sharedAt ?? p.createdAt ?? 0),
    })),
  ]);

  const privSearchTokens = buildSearchTokens([
    ...privThoughts.map((t) => ({
      kind: "thought" as const,
      id: String(t.id),
      texts: [String(t.body ?? "")],
      rank: Number(t.createdAt ?? 0),
    })),
    ...privPastes.map((p) => ({
      kind: "paste" as const,
      id: String(p.id),
      texts: [String(p.title ?? ""), String(p.body ?? ""), String(p.excerpt ?? ""), String(p.language ?? "")],
      rank: Number(p.createdAt ?? 0),
    })),
  ]);

  // 3. Stage into a fresh temp directory and populate BOTH `public` and `private` via sqlite-mvcc!
  const tmpDir = `${outDir}.staging.${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const adapter = new FsR2Adapter(tmpDir);
  const db = new MvccDatabase({
    wasmModule,
    adapter,
    allowRemoteWrites: true,
    maxCachedChunks: 512,
    maxConcurrency: 8,
  });

  try {
    console.log("Initializing public and private sqlite-mvcc databases...");
    const ddlStmts = schemaSql
      .split(";")
      .map((s) => s.replace(/--[^\n]*/g, "").trim())
      .filter(Boolean);

    await db.open("s3://public");
    await db.withWriteTransaction(async (tx) => {
      for (const stmt of ddlStmts) await tx.exec(stmt);
    });

    // Initialize private schema on its own open first so `CREATE TABLE/INDEX` targets `main` cleanly.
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

    console.log("Writing PUBLIC database (single bulk transaction)...");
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
    const searchCols = ["id", "token", "itemKind", "itemId", "rank"];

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
      await insertRowsInTx(tx, "main", "searchToken", searchCols, pubSearchTokens);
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
      await insertRowsInTx(tx, "priv", "searchToken", searchCols, privSearchTokens);
    });

    console.log("Garbage-collecting obsolete DDL segments...");
    const pubDeleted = await db.gcObjects("main", false, 0n);
    const privDeleted = await db.gcObjects("priv", false, 0n);
    console.log(`  Obsolete segments deleted: public=${pubDeleted}, private=${privDeleted}`);

    db.close();

    // 4. Cold verification pass: verify row parity + ZERO private leakage in `public`!
    console.log("Running cold verification & privacy-leak checks...");
    const verify = new MvccDatabase({
      wasmModule,
      adapter: new FsR2Adapter(tmpDir),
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

    verify.close();

    // Swap staging dir into final outDir atomically
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, outDir);

    const pubSize = dirSizeBytes(path.join(outDir, "public"));
    const privSize = dirSizeBytes(path.join(outDir, "private"));
    console.log("");
    console.log("Migration & verification PASSED!");
    console.log(`  Public DB  : ${posts.length} posts, ${pubThoughts.length} thoughts, ${pubPastes.length} shared pastes, ${pubFramings.length} framings, ${pubSearchTokens.length} searchTokens`);
    console.log(`               ${pubSize.files} files, ${(pubSize.bytes / (1024 * 1024)).toFixed(2)} MiB in ${path.join(outDir, "public")}`);
    console.log(`  Private DB : ${privThoughts.length} thoughts, ${privPastes.length} unlisted pastes, ${pasteRevisions.length} revisions, ${privFramings.length} framings, ${clusterMemberships.length} clusterMemberships, ${privSearchTokens.length} searchTokens`);
    console.log(`               ${privSize.files} files, ${(privSize.bytes / (1024 * 1024)).toFixed(2)} MiB in ${path.join(outDir, "private")}`);

    if (shouldUpload) {
      for (const [scope, bucket] of [
        ["public", publicBucketName],
        ["private", privateBucketName],
      ] as const) {
        const scopeDir = path.join(outDir, scope);
        const relFiles = listFilesRecursive(scopeDir).sort((a, b) => {
          // Upload immutable segments BEFORE meta/head so readers never see a dangling head!
          if (a === "meta/head") return 1;
          if (b === "meta/head") return -1;
          return a.localeCompare(b);
        });
        console.log(`\nUploading ${relFiles.length} objects to R2 bucket "${bucket}"...`);
        for (const rel of relFiles) {
          const full = path.join(scopeDir, rel);
          const cacheControl = rel === "meta/head" ? "no-store" : "public, max-age=31536000, immutable";
          execFileSync(
            "pnpm",
            [
              "exec",
              "wrangler",
              "r2",
              "object",
              "put",
              `${bucket}/${rel}`,
              "--file",
              full,
              "--content-type",
              "application/octet-stream",
              "--cache-control",
              cacheControl,
              "--remote",
            ],
            { stdio: "inherit" },
          );
        }
      }
      console.log("\nR2 upload complete!");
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
