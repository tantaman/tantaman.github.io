#!/usr/bin/env node
// Live Format v5 -> Format v6 migrator for `sqlite-mvcc` dual-DB stores (public + private).
//
// Reads live Format v5 data using the Format v5 WASM binary (either from local `.mvcc-r2/`
// or directly on-demand from remote Cloudflare R2 buckets via `wrangler r2 object get`),
// copies every content table verbatim into a fresh Format v6 store under the `v6/` key prefix,
// builds `searchDocument` with native BM25 FTS (`search_doc_fts`) + IVF cosine vector
// (`search_doc_vec`) indexes, verifies 100% per-table row parity & zero private leakage,
// swaps `<out>/{public,private}/v6/` atomically (leaving untouched v5 files alongside),
// and optionally uploads `v6/*` to R2.
//
// Usage:
//   node scripts/migrate-v5-to-v6.ts [--from-local .mvcc-r2 | --from-r2] [--out .mvcc-r2]
//     [--v5-wasm src/db/wasm/sqlite_mvcc_lib.v5.wasm]
//     [--public-bucket tantaman-db-public] [--private-bucket tantaman-db-private]
//     [--no-embed] [--upload]

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { FsR2Adapter } from "../server/db/fs-r2-adapter.ts";
import {
  MVCC_FORMAT_VERSION,
  MVCC_STORAGE_PREFIX,
  normalizeStoragePrefix,
  prefixObjectKey,
} from "../server/db/storage-prefix.ts";
import {
  buildPasteSearchDoc,
  buildPostSearchDoc,
  buildThoughtSearchDoc,
  type SearchDocumentInput,
} from "../shared/search-docs.ts";
import {
  MvccDatabase,
  baseObjUri,
  hex16,
  splitSqlStatements,
  type HeadFetchResult,
  type ObjectStoreAdapter,
  type SqlRow,
  type SqlValue,
} from "../src/db/mvcc-driver.ts";
import { computeSearchEmbeddings } from "./lib/backfill-embeddings.ts";
import {
  dirSizeBytes,
  readMvccHeadFormat,
  swapPrefixedStore,
  uploadPrefixedToR2,
} from "./lib/mvcc-migrate-utils.ts";

const execFileAsync = promisify(execFile);

/** Every content table in `schema/content.sql` (excluding rebuilt `searchDocument` / legacy `searchToken`). */
export const CONTENT_TABLES = [
  "author",
  "post",
  "postBody",
  "postAuthor",
  "postFacet",
  "postComment",
  "thought",
  "thoughtHistory",
  "thoughtAttachment",
  "tag",
  "thoughtTag",
  "thoughtEdge",
  "project",
  "projectActivity",
  "projectAttachment",
  "projectComment",
  "projectItem",
  "task",
  "taskDependency",
  "event",
  "question",
  "location",
  "book",
  "movie",
  "thoughtMovie",
  "album",
  "thoughtAlbum",
  "bookmark",
  "thoughtBookmark",
  "amplification",
  "framing",
  "framingNode",
  "framingEdge",
  "cluster",
  "clusterMembership",
  "paste",
  "pasteBody",
  "pasteAttachment",
  "pasteFile",
  "pasteRevision",
  "pasteComment",
] as const;

const SEARCH_DOC_COLS = [
  "docId",
  "id",
  "itemKind",
  "itemId",
  "title",
  "meta",
  "body",
  "rank",
  "contentRevision",
  "embedding",
] as const;

const SEARCH_META_COLS = [
  "docId",
  "id",
  "itemKind",
  "itemId",
  "title",
  "subtitle",
  "date",
  "timestamp",
  "color",
  "language",
  "snippetFallback",
] as const;

const SKIPPED_V5_TABLES = new Set(["searchToken", "searchDocument", "searchMeta"]);

function parseSchemaTableColumns(schemaSql: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const tableRe = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*?)\);/gi;
  for (const m of schemaSql.matchAll(tableRe)) {
    const tableName = m[1];
    const body = m[2];
    const cols = new Set<string>();
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("--")) continue;
      if (/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(trimmed)) continue;
      const colMatch = /^"?([A-Za-z_][A-Za-z0-9_]*)"?\s+/.exec(trimmed);
      if (colMatch) cols.add(colMatch[1]);
    }
    out.set(tableName, cols);
  }
  return out;
}

/**
 * Read-only `ObjectStoreAdapter` that downloads live Format v5 objects on demand from remote
 * Cloudflare R2 buckets via `wrangler r2 object get --remote`, caching each `.cow` segment locally
 * in a temp directory so every segment is fetched at most once.
 */
class WranglerR2ReadOnlyAdapter implements ObjectStoreAdapter {
  private readonly publicBucket: string;
  private readonly privateBucket: string;
  private readonly prefix: string;
  private readonly cacheDir: string;
  private readonly inflight = new Map<string, Promise<Uint8Array | null>>();

  constructor(opts: {
    publicBucket: string;
    privateBucket: string;
    prefix?: string;
    cacheDir: string;
  }) {
    this.publicBucket = opts.publicBucket;
    this.privateBucket = opts.privateBucket;
    this.prefix = normalizeStoragePrefix(opts.prefix ?? "");
    this.cacheDir = opts.cacheDir;
  }

  private resolveScope(uri: string): { scope: "public" | "private"; bucket: string } {
    const base = baseObjUri(uri);
    const scope = base.replace(/^s3:\/\//, "").split("/")[0];
    if (scope === "public") return { scope: "public", bucket: this.publicBucket };
    if (scope === "private") return { scope: "private", bucket: this.privateBucket };
    throw new Error(`Unsupported MVCC URI for R2 read: ${uri}`);
  }

  private async downloadObject(bucket: string, scope: string, relKey: string): Promise<Uint8Array | null> {
    const remoteKey = prefixObjectKey(this.prefix, relKey);
    const cacheKey = `${bucket}/${remoteKey}`;
    const localFile = path.join(this.cacheDir, scope, remoteKey);

    if (fs.existsSync(localFile)) {
      return new Uint8Array(fs.readFileSync(localFile));
    }

    const existing = this.inflight.get(cacheKey);
    if (existing) return existing;

    const promise = (async (): Promise<Uint8Array | null> => {
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      const tmpFile = `${localFile}.dl.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
      try {
        await execFileAsync(
          "pnpm",
          [
            "exec",
            "wrangler",
            "r2",
            "object",
            "get",
            `${bucket}/${remoteKey}`,
            "--file",
            tmpFile,
            "--remote",
          ],
          { maxBuffer: 16 * 1024 * 1024 },
        );
        fs.renameSync(tmpFile, localFile);
        const bytes = new Uint8Array(fs.readFileSync(localFile));
        console.log(`    [r2] fetched ${bucket}/${remoteKey} (${(bytes.byteLength / 1024).toFixed(1)} KiB)`);
        return bytes;
      } catch (err) {
        fs.rmSync(tmpFile, { force: true });
        const stderr = String((err as { stderr?: string })?.stderr ?? "");
        const msg = String((err as Error)?.message ?? err);
        if (/not found|NoSuchKey|does not exist|404/i.test(stderr) || /not found|NoSuchKey|does not exist|404/i.test(msg)) {
          return null;
        }
        throw new Error(`Failed to fetch R2 object ${bucket}/${remoteKey}: ${stderr || msg}`);
      } finally {
        this.inflight.delete(cacheKey);
      }
    })();

    this.inflight.set(cacheKey, promise);
    return promise;
  }

  async getHead(uri: string, relKey: string): Promise<HeadFetchResult> {
    const { scope, bucket } = this.resolveScope(uri);
    const data = await this.downloadObject(bucket, scope, relKey);
    if (!data) return { status: 404 };
    const etag = `"r2-v5-${createHash("sha256").update(data).digest("hex").slice(0, 16)}"`;
    return { status: 200, data, etag };
  }

  async getRange(uri: string, segId: bigint, offset: number, length: number): Promise<Uint8Array | null> {
    const { scope, bucket } = this.resolveScope(uri);
    const data = await this.downloadObject(bucket, scope, `seg/${hex16(segId)}.cow`);
    if (!data) return null;
    if (offset >= data.byteLength) return new Uint8Array(0);
    const end = Math.min(data.byteLength, offset + length);
    return data.subarray(offset, end);
  }
}

export function resolveV5WasmPath(explicit?: string): string {
  const candidates = [
    explicit ? path.resolve(explicit) : null,
    path.resolve("src/db/wasm/sqlite_mvcc_lib.v5.wasm"),
    path.resolve("../../lang-maker-3/build/wasm/sqlite_mvcc_lib.wasm"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not locate a Format v5 sqlite_mvcc_lib.wasm binary.\n` +
      `Checked:\n${candidates.map((c) => `  - ${c}`).join("\n")}\n` +
      `Pass --v5-wasm <path> pointing to the legacy Format v5 WASM binary.`,
  );
}

async function readSchemaTables(
  db: MvccDatabase,
  schema: "main" | "priv",
  schemaColumns: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Map<string, SqlRow[]>> {
  const existingRows = await db.query<{ name: string }>(
    `SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  const existingNames = new Set(existingRows.map((r) => String(r.name)));

  // Guard against silently dropping any unknown user table present in v5.
  for (const name of existingNames) {
    if (SKIPPED_V5_TABLES.has(name)) continue;
    if (!schemaColumns.has(name)) {
      throw new Error(`Refusing to migrate: v5 ${schema} DB contains unexpected table "${name}" not present in schema/content.sql`);
    }
  }

  const tables = new Map<string, SqlRow[]>();
  for (const table of CONTENT_TABLES) {
    if (!existingNames.has(table)) {
      tables.set(table, []);
      continue;
    }
    const rows = await db.query<SqlRow>(`SELECT * FROM ${schema}."${table}"`);
    tables.set(table, rows);
  }
  return tables;
}

function buildSearchDocsForSchema(tables: ReadonlyMap<string, SqlRow[]>): SearchDocumentInput[] {
  const posts = tables.get("post") ?? [];
  const postBodies = new Map<string, SqlRow>();
  for (const pb of tables.get("postBody") ?? []) {
    postBodies.set(String(pb.id), pb);
  }

  const thoughts = tables.get("thought") ?? [];

  const pastes = tables.get("paste") ?? [];
  const pasteBodies = new Map<string, SqlRow>();
  for (const pb of tables.get("pasteBody") ?? []) {
    pasteBodies.set(String(pb.id), pb);
  }

  const docs: SearchDocumentInput[] = [];
  for (const p of posts) {
    const id = String(p.id);
    const bodyRow = postBodies.get(id);
    docs.push(
      buildPostSearchDoc({
        id,
        title: String(p.title ?? ""),
        date: p.date != null ? String(p.date) : null,
        color: p.color != null ? String(p.color) : null,
        description: p.description != null ? String(p.description) : "",
        thesis: p.thesis != null ? String(p.thesis) : null,
        tags: p.tags != null ? String(p.tags) : "[]",
        concern: p.concern != null ? String(p.concern) : "[]",
        body: String(bodyRow?.body ?? p.body ?? ""),
        publishedAt: Number(p.publishedAt ?? 0),
        contentRevision: p.contentRevision != null ? String(p.contentRevision) : "",
      }),
    );
  }

  for (const t of thoughts) {
    docs.push(
      buildThoughtSearchDoc({
        id: String(t.id),
        body: String(t.body ?? ""),
        createdAt: Number(t.createdAt ?? 0),
        color: t.color != null ? String(t.color) : null,
        contentRevision: t.contentRevision != null ? String(t.contentRevision) : "",
      }),
    );
  }

  for (const p of pastes) {
    const id = String(p.id);
    const bodyRow = pasteBodies.get(id);
    docs.push(
      buildPasteSearchDoc({
        id,
        title: p.title != null ? String(p.title) : null,
        excerpt: p.excerpt != null ? String(p.excerpt) : "",
        language: p.language != null ? String(p.language) : "",
        body: String(bodyRow?.body ?? p.body ?? ""),
        shared: Number(p.shared ?? 0),
        sharedAt: p.sharedAt != null ? Number(p.sharedAt) : null,
        createdAt: Number(p.createdAt ?? 0),
        updatedAt: p.updatedAt != null ? Number(p.updatedAt) : null,
        contentRevision: p.contentRevision != null ? String(p.contentRevision) : "",
      }),
    );
  }

  return docs;
}

function searchDocsToRows(
  docs: readonly SearchDocumentInput[],
  embeddings: ReadonlyMap<string, Uint8Array>,
): { docRows: SqlRow[]; metaRows: SqlRow[] } {
  const docRows: SqlRow[] = [];
  const metaRows: SqlRow[] = [];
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

async function insertRowsInTx(
  tx: { exec(sql: string, params?: readonly SqlValue[]): Promise<number> },
  schema: "main" | "priv",
  table: string,
  allowedCols: ReadonlySet<string>,
  rows: readonly SqlRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const cols = Object.keys(rows[0]).filter((c) => allowedCols.has(c));
  if (cols.length === 0) return;
  const colList = cols.map((c) => `"${c}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const sql = `INSERT INTO ${schema}."${table}" (${colList}) VALUES (${placeholders})`;
  for (const row of rows) {
    const vals = cols.map((c) => (row[c] === undefined ? null : row[c]));
    await tx.exec(sql, vals);
  }
}

export interface MigrateV5ToV6Options {
  source:
    | { kind: "local"; dir: string; prefix?: string }
    | { kind: "r2"; publicBucket: string; privateBucket: string; prefix?: string };
  sourceFormatVersion?: 5 | 6;
  outDir: string;
  targetPrefix?: string;
  v5WasmPath?: string;
  v6WasmPath?: string;
  schemaPath?: string;
  skipEmbed?: boolean;
  cachePath?: string;
  upload?: boolean;
  publicBucket?: string;
  privateBucket?: string;
}

export interface MigrateV5ToV6Summary {
  pubTotalRows: number;
  privTotalRows: number;
  pubSearchDocs: number;
  privSearchDocs: number;
  pubEmbedded: number;
  privEmbedded: number;
  tableCounts: Record<string, { public: number; private: number }>;
}

export async function migrateV5StoreToV6(opts: MigrateV5ToV6Options): Promise<MigrateV5ToV6Summary> {
  const sourceFormatVersion = opts.sourceFormatVersion ?? 5;
  const targetPrefix = normalizeStoragePrefix(opts.targetPrefix ?? MVCC_STORAGE_PREFIX);
  const schemaPath = path.resolve(opts.schemaPath ?? "schema/content.sql");
  const v6WasmPath = path.resolve(opts.v6WasmPath ?? "src/db/wasm/sqlite_mvcc_lib.wasm");
  const v5WasmPath = sourceFormatVersion === 6 ? v6WasmPath : resolveV5WasmPath(opts.v5WasmPath);

  const schemaSql = fs.readFileSync(schemaPath, "utf8");
  const schemaColumns = parseSchemaTableColumns(schemaSql);
  const ddlStmts = splitSqlStatements(schemaSql);

  const v5WasmModule = new WebAssembly.Module(fs.readFileSync(v5WasmPath));
  const v6WasmModule = new WebAssembly.Module(fs.readFileSync(v6WasmPath));

  let r2DownloadCacheDir: string | null = null;
  let srcAdapter: ObjectStoreAdapter;
  let sourceDesc: string;

  if (opts.source.kind === "local") {
    const srcPrefix = normalizeStoragePrefix(opts.source.prefix ?? "");
    const pubHeadPath = path.join(opts.source.dir, "public", prefixObjectKey(srcPrefix, "meta/head"));
    const privHeadPath = path.join(opts.source.dir, "private", prefixObjectKey(srcPrefix, "meta/head"));
    const pubFmt = readMvccHeadFormat(pubHeadPath);
    if (!pubFmt) {
      throw new Error(`No MVCC head file found at ${pubHeadPath}`);
    }
    if (pubFmt.magic !== "LMCM" || pubFmt.version !== sourceFormatVersion) {
      throw new Error(
        `Expected Format v${sourceFormatVersion} head at ${pubHeadPath}, found magic=${pubFmt.magic} ver=${pubFmt.version}`,
      );
    }
    const privFmt = readMvccHeadFormat(privHeadPath);
    if (privFmt && (privFmt.magic !== "LMCM" || privFmt.version !== sourceFormatVersion)) {
      throw new Error(
        `Expected Format v${sourceFormatVersion} head at ${privHeadPath}, found magic=${privFmt.magic} ver=${privFmt.version}`,
      );
    }
    srcAdapter = new FsR2Adapter(opts.source.dir, srcPrefix);
    sourceDesc = `local:${opts.source.dir} (pub txid=${pubFmt.txid}${privFmt ? `, priv txid=${privFmt.txid}` : ""})`;
  } else {
    r2DownloadCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "mvcc-v5-r2-src-"));
    srcAdapter = new WranglerR2ReadOnlyAdapter({
      publicBucket: opts.source.publicBucket,
      privateBucket: opts.source.privateBucket,
      prefix: opts.source.prefix ?? "",
      cacheDir: r2DownloadCacheDir,
    });
    sourceDesc = `r2:${opts.source.publicBucket}+${opts.source.privateBucket}`;
  }

  const tmpDir = `${opts.outDir}.v6-staging.${process.pid}.${Date.now()}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    // 1. Read every table from live Format v5 public + private databases.
    console.log(`Reading Format v5 source (${sourceDesc}) via ${path.basename(v5WasmPath)}...`);
    const v5Db = new MvccDatabase({
      wasmModule: v5WasmModule,
      adapter: srcAdapter,
      allowRemoteWrites: false,
      maxCachedChunks: 512,
      maxConcurrency: 6,
    });

    let pubTables: Map<string, SqlRow[]>;
    let privTables: Map<string, SqlRow[]>;
    try {
      await v5Db.open("s3://public");
      const privHead = await srcAdapter.getHead("s3://private", "meta/head");
      const hasPrivate = privHead.status === 200;
      if (hasPrivate) {
        await v5Db.attach("s3://private", "priv");
      }

      pubTables = await readSchemaTables(v5Db, "main", schemaColumns);
      privTables = hasPrivate
        ? await readSchemaTables(v5Db, "priv", schemaColumns)
        : new Map(CONTENT_TABLES.map((t) => [t, []]));
    } finally {
      v5Db.close();
    }

    const tableCounts: Record<string, { public: number; private: number }> = {};
    let pubTotalRows = 0;
    let privTotalRows = 0;
    for (const table of CONTENT_TABLES) {
      const pc = pubTables.get(table)?.length ?? 0;
      const rc = privTables.get(table)?.length ?? 0;
      tableCounts[table] = { public: pc, private: rc };
      pubTotalRows += pc;
      privTotalRows += rc;
    }
    console.log(`  Extracted ${pubTotalRows} public rows and ${privTotalRows} private rows across ${CONTENT_TABLES.length} tables.`);

    // 2. Build `searchDocument` inputs and resolve embeddings.
    const pubSearchDocs = buildSearchDocsForSchema(pubTables);
    const privSearchDocs = buildSearchDocsForSchema(privTables);

    console.log("Resolving semantic search embeddings...");
    const allEmbeddings = await computeSearchEmbeddings([...pubSearchDocs, ...privSearchDocs], {
      skipEmbed: opts.skipEmbed,
      cachePath: opts.cachePath,
    });
    const { docRows: pubSearchRows, metaRows: pubMetaRows } = searchDocsToRows(pubSearchDocs, allEmbeddings);
    const { docRows: privSearchRows, metaRows: privMetaRows } = searchDocsToRows(privSearchDocs, allEmbeddings);
    const pubEmbedded = pubSearchRows.filter((r) => r.embedding !== null).length;
    const privEmbedded = privSearchRows.filter((r) => r.embedding !== null).length;

    // 3. Initialize fresh Format v6 public + private DBs under `targetPrefix`.
    console.log(`Writing Format v6 target under prefix "${targetPrefix}" via ${path.basename(v6WasmPath)}...`);
    const dstAdapter = new FsR2Adapter(tmpDir, targetPrefix);
    const v6Db = new MvccDatabase({
      wasmModule: v6WasmModule,
      adapter: dstAdapter,
      allowRemoteWrites: true,
      maxCachedChunks: 512,
      maxConcurrency: 8,
    });

    try {
      await v6Db.open("s3://public");
      await v6Db.withWriteTransaction(async (tx) => {
        for (const stmt of ddlStmts) await tx.exec(stmt);
      });

      const privInit = new MvccDatabase({
        wasmModule: v6WasmModule,
        adapter: dstAdapter,
        allowRemoteWrites: true,
        maxCachedChunks: 512,
        maxConcurrency: 8,
      });
      await privInit.open("s3://private");
      await privInit.withWriteTransaction(async (tx) => {
        for (const stmt of ddlStmts) await tx.exec(stmt);
      });
      privInit.close();

      await v6Db.attach("s3://private", "priv");

      const searchDocColSet = new Set<string>(SEARCH_DOC_COLS);
      const searchMetaColSet = new Set<string>(SEARCH_META_COLS);

      console.log("  Bulk-inserting PUBLIC tables + searchDocument + searchMeta...");
      await v6Db.withWriteTransaction(async (tx) => {
        for (const table of CONTENT_TABLES) {
          const rows = pubTables.get(table) ?? [];
          const allowedCols = schemaColumns.get(table);
          assert.ok(allowedCols, `Missing schema column set for table "${table}"`);
          await insertRowsInTx(tx, "main", table, allowedCols, rows);
        }
        await insertRowsInTx(tx, "main", "searchDocument", searchDocColSet, pubSearchRows);
        await insertRowsInTx(tx, "main", "searchMeta", searchMetaColSet, pubMetaRows);
      });

      console.log("  Bulk-inserting PRIVATE tables + searchDocument + searchMeta...");
      await v6Db.withWriteTransaction(async (tx) => {
        for (const table of CONTENT_TABLES) {
          const rows = privTables.get(table) ?? [];
          const allowedCols = schemaColumns.get(table);
          assert.ok(allowedCols, `Missing schema column set for table "${table}"`);
          await insertRowsInTx(tx, "priv", table, allowedCols, rows);
        }
        await insertRowsInTx(tx, "priv", "searchDocument", searchDocColSet, privSearchRows);
        await insertRowsInTx(tx, "priv", "searchMeta", searchMetaColSet, privMetaRows);
      });

      console.log("  Optimizing Block-Max WAND FTS & compacting IVF vector indexes...");
      await v6Db.exec(`PRAGMA main.fts_optimize('search_doc_fts')`);
      await v6Db.exec(`PRAGMA priv.fts_optimize('search_doc_fts')`);
      if (pubEmbedded > 0) await v6Db.exec(`PRAGMA main.vec_compact('search_doc_vec')`);
      if (privEmbedded > 0) await v6Db.exec(`PRAGMA priv.vec_compact('search_doc_vec')`);

      console.log("  Garbage-collecting obsolete segments...");
      const pubGc = await v6Db.gcObjects("main", false, 0n);
      const privGc = await v6Db.gcObjects("priv", false, 0n);
      console.log(`    Obsolete segments deleted: public=${pubGc}, private=${privGc}`);
    } finally {
      v6Db.close();
    }

    // 4. Cold verification pass: exact per-table parity + zero privacy leaks + FTS & vector smoke tests!
    console.log("Running cold Format v6 verification...");
    for (const scope of ["public", "private"] as const) {
      const headPath = path.join(tmpDir, scope, prefixObjectKey(targetPrefix, "meta/head"));
      const fmt = readMvccHeadFormat(headPath);
      assert.ok(fmt, `Missing generated head at ${headPath}`);
      assert.equal(fmt.magic, "LMCM", `Invalid magic in ${headPath}`);
      assert.equal(fmt.version, MVCC_FORMAT_VERSION, `Expected Format v${MVCC_FORMAT_VERSION} in ${headPath}`);
    }

    const verify = new MvccDatabase({
      wasmModule: v6WasmModule,
      adapter: new FsR2Adapter(tmpDir, targetPrefix),
      allowRemoteWrites: false,
      maxCachedChunks: 512,
    });
    try {
      await verify.open("s3://public");
      await verify.attach("s3://private", "priv");

      const count = async (sql: string) => Number((await verify.queryOne<{ n: number }>(sql))?.n ?? -1);

      // Exact row parity for ALL 41 content tables across BOTH databases!
      for (const table of CONTENT_TABLES) {
        assert.equal(
          await count(`SELECT COUNT(*) AS n FROM main."${table}"`),
          tableCounts[table].public,
          `Row count mismatch on main.${table}`,
        );
        assert.equal(
          await count(`SELECT COUNT(*) AS n FROM priv."${table}"`),
          tableCounts[table].private,
          `Row count mismatch on priv.${table}`,
        );
      }

      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.searchDocument`), pubSearchRows.length);
      assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.searchDocument`), privSearchRows.length);
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.searchMeta`), pubMetaRows.length);
      assert.equal(await count(`SELECT COUNT(*) AS n FROM priv.searchMeta`), privMetaRows.length);

      // Zero private leakage invariants in PUBLIC DB
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.thought WHERE private != 0`), 0, "LEAK: private thought in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.task WHERE private != 0`), 0, "LEAK: private task in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.project WHERE private != 0`), 0, "LEAK: private project in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.framing WHERE private != 0`), 0, "LEAK: private framing in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.paste WHERE shared != 1`), 0, "LEAK: unlisted paste in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.pasteRevision`), 0, "LEAK: pasteRevision in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.cluster`), 0, "LEAK: cluster in public DB!");
      assert.equal(await count(`SELECT COUNT(*) AS n FROM main.clusterMembership`), 0, "LEAK: clusterMembership in public DB!");

      // Smoke-verify cold FTS on populated docs
      const samplePubDoc = pubSearchRows.find((r) => /[A-Za-z]{4,}/.test(`${r.title ?? ""} ${r.body ?? ""}`));
      if (samplePubDoc) {
        const sampleWord = (`${samplePubDoc.title ?? ""} ${samplePubDoc.body ?? ""}`.match(/[A-Za-z]{4,}/) ?? [])[0]!.toLowerCase();
        const hits = await verify.query<{ id: string }>(
          `SELECT id FROM main.searchDocument WHERE fts_match('main.search_doc_fts', ?, 5) LIMIT 5`,
          [sampleWord],
        );
        assert.ok(hits.length > 0, `Cold FTS search on main failed for sample word "${sampleWord}"`);
      }

      // Smoke-verify cold vector search if any vectors were written
      const sampleEmbedded = pubSearchRows.find((r) => r.embedding instanceof Uint8Array);
      if (sampleEmbedded && sampleEmbedded.embedding instanceof Uint8Array) {
        const vecHits = await verify.query<{ id: string }>(
          `SELECT id FROM main.searchDocument WHERE vec_match('main.search_doc_vec', ?, 5) LIMIT 5`,
          [sampleEmbedded.embedding],
        );
        assert.ok(
          vecHits.some((h) => h.id === sampleEmbedded.id),
          `Cold vector search on main did not return self-match for ${sampleEmbedded.id}`,
        );
      }
    } finally {
      verify.close();
    }

    // 5. Atomically swap only `<outDir>/{public,private}/v6/`, preserving legacy v5 files untouched.
    swapPrefixedStore(tmpDir, opts.outDir, targetPrefix);

    const pubSize = dirSizeBytes(path.join(opts.outDir, "public", targetPrefix));
    const privSize = dirSizeBytes(path.join(opts.outDir, "private", targetPrefix));
    console.log("");
    console.log("Format v5 -> v6 migration & cold verification PASSED!");
    console.log(
      `  Public DB  : ${pubTotalRows} rows, ${pubSearchRows.length} searchDocs (${pubEmbedded} embedded), ` +
        `${pubSize.files} files (${(pubSize.bytes / (1024 * 1024)).toFixed(2)} MiB) in ${path.join(opts.outDir, "public", targetPrefix)}`,
    );
    console.log(
      `  Private DB : ${privTotalRows} rows, ${privSearchRows.length} searchDocs (${privEmbedded} embedded), ` +
        `${privSize.files} files (${(privSize.bytes / (1024 * 1024)).toFixed(2)} MiB) in ${path.join(opts.outDir, "private", targetPrefix)}`,
    );

    if (opts.upload) {
      uploadPrefixedToR2(
        opts.outDir,
        opts.publicBucket ?? "tantaman-db-public",
        opts.privateBucket ?? "tantaman-db-private",
        targetPrefix,
      );
    }

    return {
      pubTotalRows,
      privTotalRows,
      pubSearchDocs: pubSearchRows.length,
      privSearchDocs: privSearchRows.length,
      pubEmbedded,
      privEmbedded,
      tableCounts,
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  } finally {
    if (r2DownloadCacheDir) {
      fs.rmSync(r2DownloadCacheDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  function argValue(flag: string, fallback: string): string {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  }
  function optArgValue(flag: string): string | undefined {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
  }

  const fromR2 = args.includes("--from-r2");
  const fromV6 = args.includes("--from-v6");
  const fromLocalDir = path.resolve(argValue("--from-local", ".mvcc-r2"));
  const outDir = path.resolve(argValue("--out", ".mvcc-r2"));
  const publicBucket = argValue("--public-bucket", "tantaman-db-public");
  const privateBucket = argValue("--private-bucket", "tantaman-db-private");
  const v5WasmPath = optArgValue("--v5-wasm");
  const srcPrefix = argValue("--v5-prefix", fromV6 ? MVCC_STORAGE_PREFIX : "");
  const skipEmbed = args.includes("--no-embed");
  const upload = args.includes("--upload");

  await migrateV5StoreToV6({
    source: fromR2
      ? { kind: "r2", publicBucket, privateBucket, prefix: srcPrefix }
      : { kind: "local", dir: fromLocalDir, prefix: srcPrefix },
    sourceFormatVersion: fromV6 ? 6 : 5,
    outDir,
    targetPrefix: MVCC_STORAGE_PREFIX,
    v5WasmPath,
    skipEmbed,
    upload,
    publicBucket,
    privateBucket,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
