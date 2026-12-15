#!/usr/bin/env node
// Standalone embedding backfill tool for an existing Format v6 `sqlite-mvcc` store.
//
// Finds `searchDocument` rows with `embedding IS NULL` (or all rows with `--force`) across
// both `public` and `private` DBs, generates 768-dim vectors via `@cf/baai/bge-base-en-v1.5`
// (reusing `.embeddings-v6-cache.json`), updates them in a single transaction per DB,
// compacts `search_doc_vec` (`PRAGMA vec_compact`), garbage-collects obsolete segments,
// and optionally uploads `v6/*` to Cloudflare R2 (`--upload`).
//
// Usage:
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/backfill-embeddings.ts \
//     [--dir .mvcc-r2] [--force] [--upload]

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { FsR2Adapter } from "../server/db/fs-r2-adapter.ts";
import {
  MVCC_FORMAT_VERSION,
  MVCC_STORAGE_PREFIX,
  normalizeStoragePrefix,
  prefixObjectKey,
} from "../server/db/storage-prefix.ts";
import type { SearchDocumentInput, SearchItemKind } from "../shared/search-docs.ts";
import { MvccDatabase } from "../src/db/mvcc-driver.ts";
import { computeSearchEmbeddings } from "./lib/backfill-embeddings.ts";
import { readMvccHeadFormat, uploadPrefixedToR2 } from "./lib/mvcc-migrate-utils.ts";

interface StoredSearchDocRow {
  id: string;
  itemKind: SearchItemKind;
  itemId: string;
  title: string;
  meta: string;
  body: string;
  rank: number;
  contentRevision: string;
  embedding: Uint8Array | null;
}

const args = process.argv.slice(2);
function argValue(flag: string, fallback: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const storeDir = path.resolve(argValue("--dir", ".mvcc-r2"));
const prefix = normalizeStoragePrefix(argValue("--prefix", MVCC_STORAGE_PREFIX));
const force = args.includes("--force");
const shouldUpload = args.includes("--upload");
const publicBucket = argValue("--public-bucket", "tantaman-db-public");
const privateBucket = argValue("--private-bucket", "tantaman-db-private");

const wasmModule = new WebAssembly.Module(
  fs.readFileSync(path.resolve("src/db/wasm/sqlite_mvcc_lib.wasm")),
);

async function main() {
  const pubHeadPath = path.join(storeDir, "public", prefixObjectKey(prefix, "meta/head"));
  const pubFmt = readMvccHeadFormat(pubHeadPath);
  if (!pubFmt || pubFmt.magic !== "LMCM" || pubFmt.version !== MVCC_FORMAT_VERSION) {
    throw new Error(
      `Expected Format v${MVCC_FORMAT_VERSION} store at ${pubHeadPath}. ` +
        `Run \`pnpm migrate:v5-to-v6\` first.`,
    );
  }

  const adapter = new FsR2Adapter(storeDir, prefix);
  const db = new MvccDatabase({
    wasmModule,
    adapter,
    allowRemoteWrites: true,
    maxCachedChunks: 512,
    maxConcurrency: 8,
  });

  let updatedPub = 0;
  let updatedPriv = 0;
  let samplePubId: string | null = null;
  let samplePubVec: Uint8Array | null = null;

  try {
    await db.open("s3://public");
    await db.attach("s3://private", "priv");

    const whereClause = force ? "" : "WHERE embedding IS NULL";
    const pubMissing = await db.query<StoredSearchDocRow>(
      `SELECT id, itemKind, itemId, title, meta, body, rank, contentRevision, embedding
       FROM main.searchDocument ${whereClause}`,
    );
    const privMissing = await db.query<StoredSearchDocRow>(
      `SELECT id, itemKind, itemId, title, meta, body, rank, contentRevision, embedding
       FROM priv.searchDocument ${whereClause}`,
    );

    console.log(
      `Found ${pubMissing.length} public and ${privMissing.length} private searchDocument rows ` +
        `${force ? "(forced re-embed)" : "missing embeddings"}.`,
    );

    if (pubMissing.length > 0 || privMissing.length > 0) {
      const toInputs = (rows: StoredSearchDocRow[]): SearchDocumentInput[] =>
        rows.map((r) => ({
          id: r.id,
          itemKind: r.itemKind,
          itemId: r.itemId,
          title: r.title,
          meta: r.meta,
          body: r.body,
          rank: Number(r.rank),
          contentRevision: r.contentRevision,
        }));

      const embeddings = await computeSearchEmbeddings([
        ...toInputs(pubMissing),
        ...toInputs(privMissing),
      ]);

      const pubToWrite = pubMissing
        .map((r) => ({ id: r.id, vec: embeddings.get(r.id) }))
        .filter((x): x is { id: string; vec: Uint8Array } => x.vec instanceof Uint8Array);
      const privToWrite = privMissing
        .map((r) => ({ id: r.id, vec: embeddings.get(r.id) }))
        .filter((x): x is { id: string; vec: Uint8Array } => x.vec instanceof Uint8Array);

      if (pubToWrite.length > 0) {
        console.log(`Updating ${pubToWrite.length} PUBLIC searchDocument embeddings...`);
        await db.withWriteTransaction(async (tx) => {
          for (const item of pubToWrite) {
            await tx.exec(`UPDATE main.searchDocument SET embedding = ? WHERE id = ?`, [item.vec, item.id]);
          }
        });
        updatedPub = pubToWrite.length;
        samplePubId = pubToWrite[0].id;
        samplePubVec = pubToWrite[0].vec;
        console.log("Compacting main.search_doc_vec...");
        await db.exec(`PRAGMA main.vec_compact('search_doc_vec')`);
      }

      if (privToWrite.length > 0) {
        console.log(`Updating ${privToWrite.length} PRIVATE searchDocument embeddings...`);
        await db.withWriteTransaction(async (tx) => {
          for (const item of privToWrite) {
            await tx.exec(`UPDATE priv.searchDocument SET embedding = ? WHERE id = ?`, [item.vec, item.id]);
          }
        });
        updatedPriv = privToWrite.length;
        console.log("Compacting priv.search_doc_vec...");
        await db.exec(`PRAGMA priv.vec_compact('search_doc_vec')`);
      }

      if (updatedPub > 0 || updatedPriv > 0) {
        const pubGc = updatedPub > 0 ? await db.gcObjects("main", false, 0n) : 0;
        const privGc = updatedPriv > 0 ? await db.gcObjects("priv", false, 0n) : 0;
        console.log(`Garbage-collected obsolete segments: public=${pubGc}, private=${privGc}`);
      }
    }
  } finally {
    db.close();
  }

  if (samplePubId && samplePubVec) {
    console.log("Running cold vector index smoke check...");
    const verify = new MvccDatabase({
      wasmModule,
      adapter: new FsR2Adapter(storeDir, prefix),
      allowRemoteWrites: false,
    });
    try {
      await verify.open("s3://public");
      const hits = await verify.query<{ id: string }>(
        `SELECT id FROM main.searchDocument WHERE vec_match('main.search_doc_vec', ?, 5) LIMIT 5`,
        [samplePubVec],
      );
      assert.ok(
        hits.some((h) => h.id === samplePubId),
        `Cold vec_match failed to return self-match for ${samplePubId}`,
      );
      console.log("Cold vector smoke check PASSED!");
    } finally {
      verify.close();
    }
  }

  console.log(`Backfill summary: updated public=${updatedPub}, private=${updatedPriv}`);

  if (shouldUpload) {
    uploadPrefixedToR2(storeDir, publicBucket, privateBucket, prefix);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
