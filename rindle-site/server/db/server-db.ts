// Server-side `sqlite-mvcc` runtime shared by SSR preloads, `/api/mutate`, paste HTTP endpoints,
// attachment metadata lookup, and post-commit enrichments.
//
// Maintains ONE warm serialized `MvccDatabase` per Worker isolate (`s3://public` as `main`,
// `s3://private` ATTACHed as `priv`) to keep memory footprint well within Cloudflare Workers'
// 128 MiB limit while giving zero-hop reads & instant read-your-own-writes across SSR and API calls.
//
// Access control is enforced strictly by callers:
//   - Public SSR queries touch ONLY `main.*` (`admin = false`).
//   - Unlisted paste capability endpoints check `main` then `priv` by exact ID.
//   - `/api/mutate` gates every write with Better Auth (`requireAccount` / `requirePublisher`).

import wasmModule from "#mvcc-wasm-server";

import {
  CasConflictError,
  MvccDatabase,
  type ObjectStoreAdapter,
  type PublishedHead,
  type SqlRow,
  type SqlValue,
} from "../../src/db/mvcc-driver.ts";
import { CloudflareR2Adapter, type WorkerR2Buckets } from "./r2-adapter.ts";

export const PUBLIC_DB_URI = "s3://public";
export const PRIVATE_DB_URI = "s3://private";

export interface ServerSql {
  query<T extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<number>;
}

export async function loadDbBuckets(): Promise<WorkerR2Buckets | null> {
  try {
    const specifier = "cloudflare:workers";
    const workers = (await import(/* @vite-ignore */ specifier)) as {
      env?: { PUBLIC_DB_BUCKET?: R2Bucket; PRIVATE_DB_BUCKET?: R2Bucket };
    };
    const publicBucket = workers.env?.PUBLIC_DB_BUCKET;
    const privateBucket = workers.env?.PRIVATE_DB_BUCKET;
    if (publicBucket && privateBucket) {
      return { publicBucket, privateBucket };
    }
    return null;
  } catch {
    return null;
  }
}

export function localDbRootDir(): string {
  return process.env.MVCC_R2_DIR || `${process.cwd()}/.mvcc-r2`;
}

async function createServerAdapter(): Promise<ObjectStoreAdapter> {
  const buckets = await loadDbBuckets();
  if (buckets) return new CloudflareR2Adapter(buckets);
  const { FsR2Adapter } = await import("./fs-r2-adapter.ts");
  return new FsR2Adapter(localDbRootDir());
}

// Per-isolate singleton + async mutex so concurrent requests never interleave SQL on one handle.
let cachedDb: MvccDatabase | null = null;
let lastSyncAt = 0;
let lockChain: Promise<void> = Promise.resolve();

const READ_SYNC_INTERVAL_MS = 3_000;

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = lockChain;
  lockChain = prev.then(() => next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function ensureDbOpen(): Promise<MvccDatabase> {
  if (cachedDb && cachedDb.isOpen) return cachedDb;
  const adapter = await createServerAdapter();
  const db = new MvccDatabase({
    wasmModule,
    adapter,
    allowRemoteWrites: true,
    maxCachedChunks: 96,  // 12 MiB RAM cache per isolate (96 x 128 KiB chunks)
    maxConcurrency: 6,    // Cloudflare Workers concurrent subrequest cap
  });
  await db.open(PUBLIC_DB_URI);
  await db.attach(PRIVATE_DB_URI, "priv");
  cachedDb = db;
  lastSyncAt = Date.now();
  return db;
}

export function resetServerDb(): void {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {}
    cachedDb = null;
  }
  lastSyncAt = 0;
}

async function syncSchemas(db: MvccDatabase, schemas: readonly ("main" | "priv")[]): Promise<void> {
  for (const s of schemas) {
    if (db.hasSchema(s)) {
      await db.syncRemote(s);
    }
  }
  lastSyncAt = Date.now();
}

/**
 * Run a read-only server operation against the warm isolate database.
 * Syncs `main` (and `priv` when `includePrivate` is true) if older than `READ_SYNC_INTERVAL_MS`
 * or when `fresh: true` is requested.
 */
export async function withServerRead<T>(
  fn: (db: MvccDatabase) => Promise<T>,
  opts: { includePrivate?: boolean; fresh?: boolean } = {},
): Promise<T> {
  return withLock(async () => {
    const db = await ensureDbOpen();
    const now = Date.now();
    if (opts.fresh || now - lastSyncAt >= READ_SYNC_INTERVAL_MS) {
      await syncSchemas(db, opts.includePrivate ? ["main", "priv"] : ["main"]);
    }
    return fn(db);
  });
}

/**
 * Run an authoritative write mutation with automatic HTTP 412 CAS conflict retry.
 * Syncs both `main` and `priv` before running `fn` so writes always validate against the latest R2 head.
 * On `CasConflictError`, tears down and reopens the isolate handle cleanly before retrying.
 */
export async function withServerWrite<T>(
  fn: (db: MvccDatabase) => Promise<{ result: T; publishedHeads: PublishedHead[] }>,
  maxAttempts = 8,
): Promise<{ result: T; publishedHeads: PublishedHead[] }> {
  return withLock(async () => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const db = await ensureDbOpen();
      try {
        await syncSchemas(db, ["main", "priv"]);
        const out = await fn(db);
        lastSyncAt = Date.now();
        return out;
      } catch (err) {
        if (err instanceof CasConflictError && attempt < maxAttempts) {
          resetServerDb();
          continue;
        }
        if (err instanceof CasConflictError) {
          resetServerDb();
        }
        throw err;
      }
    }
    throw new CasConflictError("Exceeded maximum CAS conflict retries");
  });
}

/**
 * Thin `ServerSql` adapter for background post-commit tasks (`scheduleThoughtEnrichments`,
 * `cleanupPasteFiles`) that execute small follow-up SQL queries/updates across `main` and `priv`.
 */
export function createServerSql(schema: "main" | "priv" = "main"): ServerSql {
  const qualify = (sql: string) => {
    if (schema === "main") return sql;
    // Background enrichment helpers write simple single-table SELECT/UPDATE statements.
    return sql.replace(/\b(FROM|UPDATE|INTO)\s+("?[a-zA-Z_][a-zA-Z0-9_]*"?)/gi, `$1 priv.$2`);
  };
  return {
    query: <T extends object = SqlRow>(sql: string, params: readonly SqlValue[] = []) =>
      withServerRead((db) => db.query<T>(qualify(sql), params), {
        includePrivate: schema === "priv",
        fresh: true,
      }),
    execute: async (sql: string, params: readonly SqlValue[] = []) => {
      const { result } = await withServerWrite(async (db) => {
        const { changes, publishedHeads } = await db.exec(qualify(sql), params);
        return { result: changes, publishedHeads };
      });
      return result;
    },
  };
}
