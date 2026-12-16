// End-to-end integration tests for the sqlite-mvcc dual-DB (public + private) migration:
//   - Authoritative mutations (posts, thoughts, pastes, comments, framings, auth gates)
//   - Crash-safe cross-DB visibility moves (public <-> private)
//   - Zero-GET `applyRemoteHead` browser read-your-own-writes
//   - `/api/db/*` R2 proxy access control (403 on private, 304 ETag, 206 Range)
//   - Unlisted paste capability URLs (`handleApiPasteDetail`, `/diff`, `/comments`, `/raw`)
//   - Non-admin comment mutations never leaking `heads.private`

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ulid } from "ulid";

import { migrateV5StoreToV6 } from "../scripts/migrate-v5-to-v6.ts";
import { EMBEDDING_DIMS, encodeFloat32Vector, searchDocId, vectorToBase64 } from "../shared/search-docs.ts";
import { framingsQuery, framingQuery } from "../src/components/Framing.queries.ts";
import { pastesQuery } from "../src/components/Paste.queries.ts";
import { postQuery } from "../src/components/PostView.queries.ts";
import { postsQuery } from "../src/components/PostCard.queries.ts";
import {
  hybridSearchQuery,
  normalizeSearchTags,
  searchFacetsQuery,
  searchPastesQuery,
  searchPostsQuery,
  searchTagsQuery,
  searchThoughtsQuery,
} from "../src/components/Search.queries.ts";
import { thoughtQuery, thoughtsQuery } from "../src/components/ThoughtCard.queries.ts";
import { MvccDatabase, splitSqlStatements, type ObjectStoreAdapter } from "../src/db/mvcc-driver.ts";
import type { SqlRunner } from "../src/db/types.ts";
import { FsR2Adapter } from "./db/fs-r2-adapter.ts";
import { handleDbProxy } from "./db/r2-proxy.ts";
import { resetServerDb, withServerRead, withServerWrite } from "./db/server-db.ts";
import { MVCC_STORAGE_PREFIX } from "./db/storage-prefix.ts";
import wasmNode from "./db/wasm-node.ts";
import { runAuthoritativeMutation } from "./mutations.ts";
import {
  handleApiPasteComments,
  handleApiPasteDetail,
  handleApiPasteDiff,
} from "./paste-capability-http.ts";
import { handlePasteRaw } from "./paste-http.ts";

const CONTENT_DDL = await readFile(new URL("../schema/content.sql", import.meta.url), "utf8");

async function initTempStore(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mvcc-site-int-"));
  process.env.MVCC_R2_DIR = dir;
  resetServerDb();

  const stmts = splitSqlStatements(CONTENT_DDL);
  await withServerWrite(async (db) => {
    const heads = [];
    for (const schema of ["main", "priv"] as const) {
      const { publishedHeads } = await db.withWriteTransaction(async (tx) => {
        for (const raw of stmts) {
          const qualified = raw
            .replace(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+/i, `CREATE TABLE IF NOT EXISTS ${schema}.`)
            .replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+/i, `CREATE $1INDEX IF NOT EXISTS ${schema}.`);
          await tx.exec(qualified);
        }
      });
      heads.push(...publishedHeads);
    }
    return { result: null, publishedHeads: heads };
  });
  return dir;
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const ADMIN = {
  subject: "test-admin",
  username: "tantaman",
  displayName: "Matt",
  role: "admin" as const,
};

const READER = {
  subject: "test-reader",
  username: "reader",
  displayName: "Reader",
  role: "reader" as const,
};

test("sqlite-mvcc dual-DB mutations, visibility moves, R2 proxy, capability URLs, and zero-GET head apply", async (t) => {
  const prevDir = process.env.MVCC_R2_DIR;
  const dir = await initTempStore();

  async function runQuery<TArgs, TData>(
    factory: { (args: TArgs): { def: { run: (r: SqlRunner, a: TArgs) => Promise<TData> }; args: TArgs } },
    args: TArgs,
    admin: boolean,
  ): Promise<TData> {
    const bound = factory(args);
    return withServerRead(
      (db) => {
        const runner: SqlRunner = {
          query: (sql, params) => db.query(sql, params),
          queryOne: (sql, params) => db.queryOne(sql, params),
          admin,
          isBrowser: false,
          capabilityRead: false,
        };
        return bound.def.run(runner, bound.args);
      },
      { includePrivate: true, fresh: true },
    );
  }

  try {
    await t.test("auth gates reject anonymous and non-admin authoring", async () => {
      await assert.rejects(
        () =>
          runAuthoritativeMutation(
            "createThought",
            {
              thought: {
                id: ulid(),
                body: "nope",
                bodyHash: "h",
                createdAt: 1,
                updatedAt: 1,
                parentId: null,
                private: 0,
                contentRevision: ulid(),
              },
              tags: [],
              attachments: [],
              edges: [],
              enrichments: {
                projects: [], tasks: [], taskDependencies: [], events: [], questions: [],
                locations: [], movies: [], books: [], albums: [],
              },
            },
            READER,
          ),
        (err: any) => err?.status === 403,
      );

      await assert.rejects(
        () =>
          runAuthoritativeMutation(
            "createPostComment",
            {
              comment: {
                id: ulid(),
                postId: "p1",
                authorName: "anon",
                parentId: null,
                body: "hi",
                createdAt: 1,
              },
            },
            undefined,
          ),
        (err: any) => err?.status === 401,
      );
    });

    await t.test("savePost writes vertically partitioned body + searchDocument and applies zero-GET head to a cold reader", async () => {
      // Open a separate read-only client handle BEFORE the mutation
      const baseAdapter = new FsR2Adapter(dir);
      let headGetsAfterWarm = 0;
      const countingAdapter: ObjectStoreAdapter = {
        getHead: async (uri, relKey, ifNoneMatch) => {
          headGetsAfterWarm++;
          return baseAdapter.getHead(uri, relKey, ifNoneMatch);
        },
        getRange: (uri, segId, off, len) => baseAdapter.getRange(uri, segId, off, len),
      };
      const browserDb = new MvccDatabase({
        wasmModule: wasmNode,
        adapter: countingAdapter,
        allowRemoteWrites: false,
      });
      await browserDb.open("s3://public");
      assert.equal((await browserDb.query("SELECT id FROM main.post")).length, 0);
      headGetsAfterWarm = 0;

      const res = await runAuthoritativeMutation(
        "savePost",
        {
          post: {
            id: "2026-12-14-mvcc-live",
            title: "MVCC Over R2",
            date: "2026-12-14",
            publishedAt: Date.parse("2026-12-14T00:00:00Z"),
            description: "Incremental range reads from Cloudflare R2",
            thesis: "Small B+Tree reads scale effortlessly",
            tags: JSON.stringify(["software"]),
            concern: JSON.stringify(["systems"]),
            form: "essay",
            kind: "original",
            image: null,
            html: "<p>Hello MVCC World</p>",
            body: "# MVCC Over R2\n\nHello MVCC World with xylophone keyword.",
            cardImage: null,
            pinned: 0,
            readingMinutes: 2,
            color: "#336699",
            contentRevision: ulid(),
            colorRevision: null,
            colorProjectionVersion: null,
            colorStatus: "pending",
          },
          facets: [{ id: ulid(), facet: "tag", value: "software", position: 0 }],
          postAuthorId: ulid(),
        },
        ADMIN,
      );

      assert.ok(res.heads.public, "savePost must return public head snapshot");
      assert.equal(res.heads.private, undefined, "savePost must not mutate private DB");

      // Apply the returned 4 KiB head directly into the separate browser DB — ZERO getHead calls!
      const applied = await browserDb.applyRemoteHead(
        "main",
        decodeBase64(res.heads.public.dataB64),
        res.heads.public.etag,
      );
      assert.equal(applied, true);
      const browserRows = await browserDb.query<{ id: string; title: string }>(
        "SELECT id, title FROM main.post WHERE id = ?",
        ["2026-12-14-mvcc-live"],
      );
      assert.equal(browserRows.length, 1);
      assert.equal(browserRows[0].title, "MVCC Over R2");
      assert.equal(headGetsAfterWarm, 0, "applyRemoteHead must not perform any GET meta/head");
      browserDb.close();

      // Verify post detail join + FTS search (exact, Porter-stemmed, prefix, quoted phrase)
      const detail = await runQuery(postQuery, "2026-12-14-mvcc-live", false);
      assert.equal(detail?.html, "<p>Hello MVCC World</p>");
      const list = await runQuery(postsQuery, { limit: 50 }, false);
      assert.equal(list.length, 1);
      const found = await runQuery(searchPostsQuery, { search: "xylophone", limit: 10 }, false);
      assert.equal(found.length, 1);
      assert.equal(found[0].id, "2026-12-14-mvcc-live");

      const stemmed = await runQuery(hybridSearchQuery, { search: "xylophones", limit: 10 }, false);
      assert.equal(stemmed.length, 1);
      assert.equal(stemmed[0].id, "2026-12-14-mvcc-live");
      assert.equal(stemmed[0].matchMode, "lexical");

      const prefixed = await runQuery(hybridSearchQuery, { search: "xylo", limit: 10 }, false);
      assert.equal(prefixed.length, 1);
      assert.equal(prefixed[0].id, "2026-12-14-mvcc-live");

      const phrase = await runQuery(hybridSearchQuery, { search: '"MVCC World"', limit: 10 }, false);
      assert.equal(phrase.length, 1);
      assert.equal(phrase[0].id, "2026-12-14-mvcc-live");
    });

    await t.test("hybridSearchQuery combines FTS + IVF vector search with RRF ranking and cosine distance filtering", async () => {
      // Seed deterministic 768-dim orthogonal basis vectors:
      //   axis 0 = "database architecture" concept
      //   axis 1 = "culinary" concept (unrelated)
      const makeAxisVec = (weights: Record<number, number>): Uint8Array => {
        const arr = new Array<number>(EMBEDDING_DIMS).fill(0);
        for (const [axis, w] of Object.entries(weights)) arr[Number(axis)] = w;
        return encodeFloat32Vector(arr);
      };

      const dbConceptVec = makeAxisVec({ 0: 1.0 });
      const weakConceptVec = makeAxisVec({ 0: 0.4, 1: 0.9165 }); // cosine sim ~0.4 -> dist ~0.60 > 0.42
      const unrelatedVec = makeAxisVec({ 1: 1.0 }); // cosine sim 0 -> dist 1.0

      // Add a second post that shares NO lexical terms with "distributed storage"
      // but sits right on axis 0, plus a culinary post with weak similarity.
      const semanticOnlyPostId = "2026-12-14-semantic-only";
      const distantPostId = "2026-12-14-culinary-distant";
      for (const p of [
        {
          id: semanticOnlyPostId,
          title: "Immutability in Object Stores",
          body: "Content-addressed segments allow lock-free snapshots across global edge nodes.",
          publishedAt: Date.parse("2026-12-13T00:00:00Z"),
        },
        {
          id: distantPostId,
          title: "Sourdough Hydration Ratios",
          body: "Fermentation temperatures and baker percentages for rustic loaves.",
          publishedAt: Date.parse("2026-12-12T00:00:00Z"),
        },
      ]) {
        await runAuthoritativeMutation(
          "savePost",
          {
            post: {
              id: p.id,
              title: p.title,
              date: "2026-12-13",
              publishedAt: p.publishedAt,
              description: "",
              thesis: null,
              tags: "[]",
              concern: "[]",
              form: "essay",
              kind: "original",
              image: null,
              html: `<p>${p.body}</p>`,
              body: p.body,
              cardImage: null,
              pinned: 0,
              readingMinutes: 1,
              color: null,
              contentRevision: ulid(),
              colorRevision: null,
              colorProjectionVersion: null,
              colorStatus: "pending",
            },
            facets: [],
            postAuthorId: ulid(),
          },
          ADMIN,
        );
      }

      // Attach embeddings directly to main.searchDocument and compact the IVF index
      await withServerWrite(async (db) => {
        const { publishedHeads } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(`UPDATE main.searchDocument SET embedding = ? WHERE id = ?`, [
            dbConceptVec,
            searchDocId("post", "2026-12-14-mvcc-live"),
          ]);
          await tx.exec(`UPDATE main.searchDocument SET embedding = ? WHERE id = ?`, [
            dbConceptVec,
            searchDocId("post", semanticOnlyPostId),
          ]);
          await tx.exec(`UPDATE main.searchDocument SET embedding = ? WHERE id = ?`, [
            weakConceptVec,
            searchDocId("post", distantPostId),
          ]);
        });
        await db.exec(`PRAGMA main.vec_compact('search_doc_vec')`);
        return { result: null, publishedHeads };
      });

      // Query lexically matches `mvcc-live` ("xylophone") AND semantically matches BOTH `mvcc-live`
      // and `semantic-only` on axis 0. `culinary-distant` has dist ~0.60 > MAX_SEMANTIC_ONLY_DISTANCE
      // so it must be filtered out!
      const hybridHits = await runQuery(
        hybridSearchQuery,
        {
          search: "xylophone",
          limit: 10,
          vectorB64: vectorToBase64(dbConceptVec),
        },
        false,
      );
      assert.equal(hybridHits.length, 2, `Expected 2 hits (1 hybrid + 1 semantic), got ${hybridHits.length}`);
      assert.equal(hybridHits[0].id, "2026-12-14-mvcc-live", "Hybrid match must rank #1 via RRF");
      assert.equal(hybridHits[0].matchMode, "hybrid");
      assert.equal(hybridHits[1].id, semanticOnlyPostId);
      assert.equal(hybridHits[1].matchMode, "semantic");

      // Pure semantic query (zero lexical matches anywhere) returns axis-0 docs only
      const semanticOnly = await runQuery(
        hybridSearchQuery,
        {
          search: "unmatchedqueryterm",
          limit: 10,
          vectorB64: vectorToBase64(dbConceptVec),
        },
        false,
      );
      assert.equal(semanticOnly.length, 2);
      assert.ok(semanticOnly.every((h) => h.matchMode === "semantic"));

      // Orthogonal query vector (axis 1) finds only the distant culinary doc? Wait: weakConceptVec
      // has axis 1 = 0.9165 (dist ~0.08 < 0.42), while dbConceptVec has axis 1 = 0 (dist 1.0 > 0.42)!
      const culinaryHits = await runQuery(
        hybridSearchQuery,
        {
          search: "unmatchedqueryterm",
          limit: 10,
          vectorB64: vectorToBase64(unrelatedVec),
        },
        false,
      );
      assert.equal(culinaryHits.length, 1);
      assert.equal(culinaryHits[0].id, distantPostId);
    });

    await t.test("thought create + public <-> private cross-DB visibility moves leave zero leaks", async () => {
      const id = ulid();
      await runAuthoritativeMutation(
        "createThought",
        {
          thought: {
            id,
            body: "Public alpha thought with persimmon token",
            bodyHash: "h1",
            createdAt: 1_000,
            updatedAt: 1_000,
            parentId: null,
            private: 0,
            contentRevision: ulid(),
          },
          tags: [],
          attachments: [],
          edges: [],
          enrichments: {
            projects: [], tasks: [], taskDependencies: [], events: [], questions: [],
            locations: [], movies: [], books: [], albums: [],
          },
        },
        ADMIN,
      );

      assert.equal((await runQuery(thoughtsQuery, { limit: 40 }, false)).length, 1);
      assert.equal((await runQuery(searchThoughtsQuery, { search: "persimmon", limit: 10 }, false)).length, 1);

      // Move public -> private
      const movePriv = await runAuthoritativeMutation(
        "editThought",
        {
          id,
          expectedVersion: 1,
          historyId: ulid(),
          body: "Now secret persimmon thought",
          bodyHash: "h2",
          updatedAt: 2_000,
          contentRevision: ulid(),
          private: 1,
          tags: [],
          attachments: [],
        },
        ADMIN,
      );
      assert.ok(movePriv.heads.public && movePriv.heads.private, "visibility move mutates both DBs");

      // Public queries see ZERO rows and ZERO search hits; admin sees the updated row + history!
      assert.equal((await runQuery(thoughtsQuery, { limit: 40 }, false)).length, 0);
      assert.equal(await runQuery(thoughtQuery, id, false), null);
      assert.equal((await runQuery(searchThoughtsQuery, { search: "persimmon", limit: 10 }, false)).length, 0);

      const adminDetail = await runQuery(thoughtQuery, id, true);
      assert.ok(adminDetail);
      assert.equal(adminDetail.private, 1);
      assert.equal(adminDetail.body, "Now secret persimmon thought");
      assert.equal(adminDetail.history.length, 1);
      assert.equal(adminDetail.history[0].body, "Public alpha thought with persimmon token");

      // Move private -> public
      await runAuthoritativeMutation(
        "editThought",
        {
          id,
          expectedVersion: 2,
          historyId: ulid(),
          body: "Back in public light",
          bodyHash: "h3",
          updatedAt: 3_000,
          contentRevision: ulid(),
          private: 0,
          tags: [],
          attachments: [],
        },
        ADMIN,
      );
      assert.equal((await runQuery(thoughtsQuery, { limit: 40 }, false)).length, 1);
      assert.equal((await runQuery(thoughtQuery, id, false))?.history.length, 2);
    });

    await t.test("unlisted pastes stay hidden from public feeds, work via capability endpoints, and never leak priv heads to readers", async () => {
      const parentId = ulid();
      const childId = ulid();
      await runAuthoritativeMutation(
        "createPaste",
        {
          paste: {
            id: parentId,
            body: "# Secret Paste\n\nHidden body line 1",
            excerpt: "Hidden body line 1",
            language: "markdown",
            title: "Secret Paste",
            createdAt: 10_000,
            parentId: null,
          },
          attachments: [],
        },
        ADMIN,
      );
      await runAuthoritativeMutation(
        "createPaste",
        {
          paste: {
            id: childId,
            body: "# Secret Fork\n\nHidden body line 2",
            excerpt: "Hidden body line 2",
            language: "markdown",
            title: "Secret Fork",
            createdAt: 11_000,
            parentId,
          },
          attachments: [],
        },
        ADMIN,
      );

      // Anonymous paste feed sees NOTHING
      assert.equal((await runQuery(pastesQuery, { limit: 40 }, false)).length, 0);
      // Admin paste feed sees the leaf child
      assert.equal((await runQuery(pastesQuery, { limit: 40 }, true)).length, 1);

      // Non-admin reader comments on unlisted paste -> writes to priv, MUST NOT leak heads.private!
      const commentRes = await runAuthoritativeMutation(
        "createPasteComment",
        {
          comment: {
            id: ulid(),
            pasteId: childId,
            authorName: "@reader",
            parentId: null,
            body: "Nice unlisted paste!",
            createdAt: 12_000,
            anchor: null,
          },
        },
        READER,
      );
      assert.equal(commentRes.heads.private, undefined, "non-admin response MUST NOT include private head bytes");

      // Capability endpoints serve unlisted detail, diff, comments, and raw with private no-store cache headers
      const detailResp = await handleApiPasteDetail(childId);
      assert.equal(detailResp.status, 200);
      assert.equal(detailResp.headers.get("Cache-Control"), "private, no-store");
      const detailJson = (await detailResp.json()) as { id: string; body: string; parent: Array<{ id: string }> };
      assert.equal(detailJson.id, childId);
      assert.match(detailJson.body, /Hidden body line 2/);
      assert.equal(detailJson.parent[0]?.id, parentId);

      const diffResp = await handleApiPasteDiff(childId);
      assert.equal(diffResp.status, 200);
      const diffJson = (await diffResp.json()) as { body: string; parent: Array<{ body: string }> };
      assert.match(diffJson.parent[0]?.body ?? "", /Hidden body line 1/);

      const commentsResp = await handleApiPasteComments(
        new Request(`http://localhost/api/paste/${childId}/comments?limit=100`),
        childId,
      );
      assert.equal(commentsResp.status, 200);
      const commentsJson = (await commentsResp.json()) as Array<{ body: string }>;
      assert.equal(commentsJson.length, 1);
      assert.equal(commentsJson[0].body, "Nice unlisted paste!");

      const rawResp = await handlePasteRaw(new Request(`http://localhost/paste/${childId}/raw`), childId);
      assert.equal(rawResp.status, 200);
      assert.equal(rawResp.headers.get("Cache-Control"), "private, no-store");
      assert.match(await rawResp.text(), /Hidden body line 2/);

      // Sharing moves paste + its comments into public DB and preserves existing searchDocument embedding
      const pasteVecArr = new Array<number>(EMBEDDING_DIMS).fill(0);
      pasteVecArr[7] = 1;
      const pasteVec = encodeFloat32Vector(pasteVecArr);
      await withServerWrite(async (db) => {
        const { publishedHeads } = await db.withWriteTransaction(async (tx) => {
          await tx.exec(`UPDATE priv.searchDocument SET embedding = ? WHERE id = ?`, [
            pasteVec,
            searchDocId("paste", childId),
          ]);
        });
        return { result: null, publishedHeads };
      });

      await runAuthoritativeMutation("setPasteShared", { id: childId, shared: 1, sharedAt: 13_000 }, ADMIN);
      assert.equal((await runQuery(pastesQuery, { limit: 40 }, false)).length, 1);
      assert.equal((await runQuery(searchPastesQuery, { search: "Secret Fork", limit: 10 }, false)).length, 1);
      const movedDoc = await withServerRead(
        (db) =>
          db.queryOne<{ embedding: Uint8Array | null }>(
            `SELECT embedding FROM main.searchDocument WHERE id = ?`,
            [searchDocId("paste", childId)],
          ),
        { includePrivate: false, fresh: true },
      );
      assert.ok(movedDoc?.embedding instanceof Uint8Array);
      assert.deepEqual(movedDoc.embedding, pasteVec, "setPasteShared must preserve searchDocument embedding");
      const publicCommentRows = await withServerRead(
        (db) => db.query<{ body: string }>("SELECT body FROM main.pasteComment WHERE pasteId = ?", [childId]),
        { includePrivate: false },
      );
      assert.equal(publicCommentRows.length, 1);
      assert.equal(publicCommentRows[0].body, "Nice unlisted paste!");
    });

    await t.test("framing visibility moves preserve nodes & edges across main <-> priv", async () => {
      const framingId = ulid();
      const nodeId = ulid();
      await runAuthoritativeMutation(
        "createFraming",
        {
          framing: {
            id: framingId,
            name: "Private Board",
            description: null,
            private: 1,
            defaultView: "board",
            createdAt: 100,
            updatedAt: 100,
          },
        },
        ADMIN,
      );
      await runAuthoritativeMutation(
        "addFramingNode",
        {
          node: {
            id: nodeId,
            framingId,
            itemType: "post",
            itemId: "2026-12-14-mvcc-live",
            x: 10,
            y: 20,
            width: null,
            height: null,
            position: 0,
          },
          updatedAt: 101,
        },
        ADMIN,
      );

      assert.equal((await runQuery(framingsQuery, { limit: 50 }, false)).length, 0);
      assert.equal((await runQuery(framingQuery, framingId, true))?.nodes.length, 1);

      // Publish framing -> moves to main
      await runAuthoritativeMutation(
        "updateFraming",
        { id: framingId, private: 0, updatedAt: 102 },
        ADMIN,
      );
      assert.equal((await runQuery(framingsQuery, { limit: 50 }, false)).length, 1);
      const pubDetail = await runQuery(framingQuery, framingId, false);
      assert.equal(pubDetail?.nodes.length, 1);
      assert.equal(pubDetail?.nodes[0].post?.title, "MVCC Over R2");
    });

    await t.test("R2 proxy gates private DB with 403, serves public meta/head with ETag + 304, and serves seg 206 Range", async () => {
      // Anonymous request to private DB -> 403
      const privDeny = await handleDbProxy(
        new Request("http://localhost/api/db/private/meta/head"),
        "private/meta/head",
      );
      assert.equal(privDeny.status, 403);

      // Invalid path traversal -> 404
      const badPath = await handleDbProxy(
        new Request("http://localhost/api/db/public/../../etc/passwd"),
        "public/../../etc/passwd",
      );
      assert.equal(badPath.status, 404);

      // Public meta/head -> 200 + ETag + 4096 bytes
      const headResp = await handleDbProxy(
        new Request("http://localhost/api/db/public/meta/head"),
        "public/meta/head",
      );
      assert.equal(headResp.status, 200);
      const etag = headResp.headers.get("ETag");
      assert.ok(etag);
      const headBytes = new Uint8Array(await headResp.arrayBuffer());
      assert.equal(headBytes.byteLength, 4096);

      // Conditional If-None-Match -> 304
      const notMod = await handleDbProxy(
        new Request("http://localhost/api/db/public/meta/head", {
          headers: { "If-None-Match": etag },
        }),
        "public/meta/head",
      );
      assert.equal(notMod.status, 304);

      // Segment 206 Range read (stored under `v6/seg/` in Format v6)
      const segFiles = (await readdir(join(dir, "public", MVCC_STORAGE_PREFIX, "seg"))).filter((f) =>
        f.endsWith(".cow"),
      );
      assert.ok(segFiles.length > 0, "expected at least one .cow segment in public DB");
      const segResp = await handleDbProxy(
        new Request(`http://localhost/api/db/public/seg/${segFiles[0]}`, {
          headers: { Range: "bytes=0-127" },
        }),
        `public/seg/${segFiles[0]}`,
      );
      assert.equal(segResp.status, 206);
      assert.equal((await segResp.arrayBuffer()).byteLength, 128);
      assert.match(segResp.headers.get("Cache-Control") ?? "", /immutable/);
    });

    await t.test("searchTagsQuery and tag-filtered hybridSearchQuery support catalog aggregation, AND filtering, and private tag isolation", async () => {
      assert.deepEqual(
        normalizeSearchTags(["  #Software ", "SYSTEMS", "software", "##", "", "craft"]),
        ["software", "systems", "craft"],
      );

      // Save a post with both a subject `tag` ("software") and a thematic `concern` ("systems").
      const taggedPostId = "2026-12-15-tagged-systems";
      await runAuthoritativeMutation(
        "savePost",
        {
          post: {
            id: taggedPostId,
            title: "Tagged Systems Architecture",
            date: "2026-12-15",
            publishedAt: Date.parse("2026-12-15T00:00:00Z"),
            description: "Systems thinking with xylophone resonance.",
            thesis: null,
            tags: JSON.stringify(["software"]),
            concern: JSON.stringify(["systems"]),
            form: "essay",
            kind: "original",
            image: null,
            html: "<p>Tagged systems post</p>",
            body: "Tagged systems post discussing architecture and xylophone harmonics.",
            cardImage: null,
            pinned: 0,
            readingMinutes: 1,
            color: null,
            contentRevision: ulid(),
            colorRevision: null,
            colorProjectionVersion: null,
            colorStatus: "pending",
          },
          facets: [
            { id: ulid(), facet: "tag", value: "software", position: 0 },
            { id: ulid(), facet: "concern", value: "systems", position: 0 },
          ],
          postAuthorId: ulid(),
        },
        ADMIN,
      );

      // Create a public thought tagged #software + #notes, and a private thought tagged #software + #secretlab.
      const pubThoughtId = ulid();
      const privThoughtId = ulid();
      const emptyEnrichments = {
        projects: [], tasks: [], taskDependencies: [], events: [], questions: [],
        locations: [], movies: [], books: [], albums: [],
      };
      await runAuthoritativeMutation(
        "createThought",
        {
          thought: {
            id: pubThoughtId,
            body: "Public note on #software and #notes with xylophone mention",
            bodyHash: "tag-pub-1",
            createdAt: 50_000,
            updatedAt: 50_000,
            parentId: null,
            private: 0,
            contentRevision: ulid(),
          },
          tags: [
            { id: ulid(), tagId: "software", name: "software", normalizedName: "software", position: 0 },
            { id: ulid(), tagId: "notes", name: "notes", normalizedName: "notes", position: 1 },
          ],
          attachments: [],
          edges: [],
          enrichments: emptyEnrichments,
        },
        ADMIN,
      );
      await runAuthoritativeMutation(
        "createThought",
        {
          thought: {
            id: privThoughtId,
            body: "Private thought on #software and #secretlab",
            bodyHash: "tag-priv-1",
            createdAt: 60_000,
            updatedAt: 60_000,
            parentId: null,
            private: 1,
            contentRevision: ulid(),
          },
          tags: [
            { id: ulid(), tagId: "software", name: "software", normalizedName: "software", position: 0 },
            { id: ulid(), tagId: "secretlab", name: "secretlab", normalizedName: "secretlab", position: 1 },
          ],
          attachments: [],
          edges: [],
          enrichments: emptyEnrichments,
        },
        ADMIN,
      );

      // Disabled fallback query returns empty without scanning.
      assert.deepEqual(await runQuery(searchTagsQuery, { enabled: false }, false), []);

      // Public tag catalog sees post tags, post concerns, and public thought tags — NEVER private tags.
      const pubCatalog = await runQuery(searchTagsQuery, {}, false);
      const pubByTag = new Map(pubCatalog.map((opt) => [opt.tag, opt]));
      assert.ok(pubByTag.has("software"));
      assert.equal(pubByTag.get("software")?.postCount, 2);
      assert.equal(pubByTag.get("software")?.thoughtCount, 1);
      assert.equal(pubByTag.get("software")?.count, 3);
      assert.deepEqual([...(pubByTag.get("software")?.facets ?? [])].sort(), ["tag", "thought"]);
      assert.equal(pubByTag.get("systems")?.postCount, 1);
      assert.deepEqual(pubByTag.get("systems")?.facets, ["concern"]);
      assert.equal(pubByTag.get("notes")?.thoughtCount, 1);
      assert.equal(pubByTag.has("secretlab"), false, "anonymous catalog must not leak private tags");

      // Admin tag catalog includes private thought tags and counts.
      const adminCatalog = await runQuery(searchTagsQuery, {}, true);
      const adminByTag = new Map(adminCatalog.map((opt) => [opt.tag, opt]));
      assert.equal(adminByTag.get("software")?.thoughtCount, 2);
      assert.equal(adminByTag.get("software")?.count, 4);
      assert.equal(adminByTag.get("secretlab")?.thoughtCount, 1);

      // Tag-only search returns posts + thoughts ordered newest-first with matchMode "tag".
      const pubSoftwareHits = await runQuery(
        hybridSearchQuery,
        { search: "", tags: ["software"], limit: 10 },
        false,
      );
      assert.equal(pubSoftwareHits.length, 3);
      assert.ok(pubSoftwareHits.every((h) => h.matchMode === "tag"));
      assert.ok(!pubSoftwareHits.some((h) => h.id === privThoughtId));

      const adminSoftwareHits = await runQuery(
        hybridSearchQuery,
        { search: "", tags: ["software"], limit: 10 },
        true,
      );
      assert.equal(adminSoftwareHits.length, 4);
      assert.ok(adminSoftwareHits.some((h) => h.id === privThoughtId));

      // Multi-tag AND intersection: only `taggedPostId` has BOTH `software` and `systems`.
      const intersectionHits = await runQuery(
        hybridSearchQuery,
        { search: "", tags: ["software", "systems"], limit: 10 },
        false,
      );
      assert.deepEqual(
        intersectionHits.map((h) => h.id),
        [taggedPostId],
      );

      // Combined tag + FTS query filters lexical matches to items matching all tags.
      const scopedTextHits = await runQuery(
        hybridSearchQuery,
        { search: "xylophone", tags: ["notes"], limit: 10 },
        false,
      );
      assert.deepEqual(
        scopedTextHits.map((h) => h.id),
        [pubThoughtId],
      );

      // Unmatched tag intersection returns empty cleanly.
      const noneHits = await runQuery(
        hybridSearchQuery,
        { search: "xylophone", tags: ["software", "nonexistent"], limit: 10 },
        false,
      );
      assert.deepEqual(noneHits, []);

      // Full facet catalog (`searchFacetsQuery`) populates tags, concerns, forms, authors, and types.
      const catalog = await runQuery(searchFacetsQuery, {}, false);
      assert.ok(catalog.concerns.some((c) => c.value === "systems" && c.count === 1));
      assert.ok(catalog.forms.some((f) => f.value === "essay" && f.count >= 1));
      assert.ok(catalog.types.some((t) => t.value === "post" && t.count >= 2));
      assert.ok(catalog.types.some((t) => t.value === "thought" && t.count >= 1));

      // `concern:` filter narrows strictly to posts with that concern.
      const concernHits = await runQuery(
        hybridSearchQuery,
        { search: "", concerns: ["systems"], limit: 10 },
        false,
      );
      assert.deepEqual(concernHits.map((h) => h.id), [taggedPostId]);

      // `type:` filter scopes results to thoughts or posts cleanly.
      const typeThoughtHits = await runQuery(
        hybridSearchQuery,
        { search: "", tags: ["software"], types: ["thought"], limit: 10 },
        false,
      );
      assert.deepEqual(typeThoughtHits.map((h) => h.id), [pubThoughtId]);

      // `title:` filter matches title words standalone and combined with facets.
      const titleHits = await runQuery(
        hybridSearchQuery,
        { search: "", titles: ["tagged architecture"], limit: 10 },
        false,
      );
      assert.deepEqual(titleHits.map((h) => h.id), [taggedPostId]);
      assert.equal(titleHits[0].matchMode, "lexical");

      const formHits = await runQuery(
        hybridSearchQuery,
        { search: "", forms: ["essay"], titles: ["tagged"], limit: 10 },
        false,
      );
      assert.deepEqual(formHits.map((h) => h.id), [taggedPostId]);
    });
  } finally {
    resetServerDb();
    if (prevDir === undefined) delete process.env.MVCC_R2_DIR;
    else process.env.MVCC_R2_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrateV5StoreToV6 migrates a live Format v5 dual-DB store to Format v6 with parity and FTS search", async (t) => {
  const v5WasmPath = resolve("src/db/wasm/sqlite_mvcc_lib.v5.wasm");
  if (!existsSync(v5WasmPath)) {
    t.skip("Format v5 WASM backup (src/db/wasm/sqlite_mvcc_lib.v5.wasm) not present");
    return;
  }

  const workDir = await mkdtemp(join(tmpdir(), "mvcc-v5-to-v6-int-"));
  try {
    const v5Module = new WebAssembly.Module(await readFile(v5WasmPath));
    const v5Adapter = new FsR2Adapter(workDir, "");

    const v5Schema = `
      CREATE TABLE IF NOT EXISTS post (
        id TEXT NOT NULL PRIMARY KEY, title TEXT NOT NULL, date TEXT, publishedAt REAL NOT NULL,
        description TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]', concern TEXT NOT NULL DEFAULT '[]',
        author TEXT NOT NULL DEFAULT '[]', form TEXT, kind TEXT, image TEXT, cardImage TEXT,
        pinned REAL NOT NULL DEFAULT 0, readingMinutes REAL NOT NULL DEFAULT 1, color TEXT,
        contentRevision TEXT NOT NULL DEFAULT '', colorRevision TEXT, colorProjectionVersion TEXT,
        colorStatus TEXT NOT NULL DEFAULT 'pending', thesis TEXT
      );
      CREATE TABLE IF NOT EXISTS postBody (id TEXT NOT NULL PRIMARY KEY, html TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS thought (
        id TEXT NOT NULL PRIMARY KEY, authorId TEXT NOT NULL, body TEXT NOT NULL, bodyHash TEXT NOT NULL,
        createdAt REAL NOT NULL, updatedAt REAL NOT NULL, version REAL NOT NULL DEFAULT 1, parentId TEXT,
        color TEXT, private REAL NOT NULL DEFAULT 0, contentRevision TEXT NOT NULL,
        colorRevision TEXT, colorProjectionVersion TEXT, colorStatus TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE TABLE IF NOT EXISTS paste (
        id TEXT NOT NULL PRIMARY KEY, authorId TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'markdown',
        title TEXT, createdAt REAL NOT NULL, parentId TEXT, shared REAL NOT NULL DEFAULT 0,
        sharedAt REAL, excerpt TEXT NOT NULL DEFAULT '', contentRevision TEXT NOT NULL DEFAULT '', updatedAt REAL
      );
      CREATE TABLE IF NOT EXISTS pasteBody (id TEXT NOT NULL PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS searchToken (
        id TEXT NOT NULL PRIMARY KEY, token TEXT NOT NULL, itemKind TEXT NOT NULL,
        itemId TEXT NOT NULL, rank REAL NOT NULL
      );
    `;
    const v5Ddl = splitSqlStatements(v5Schema);

    // Seed public v5 DB
    const pubV5 = new MvccDatabase({ wasmModule: v5Module, adapter: v5Adapter, allowRemoteWrites: true });
    await pubV5.open("s3://public");
    await pubV5.withWriteTransaction(async (tx) => {
      for (const s of v5Ddl) await tx.exec(s);
      await tx.exec(
        `INSERT INTO post (id, title, publishedAt, description, tags, concern, contentRevision) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ["2026-01-01-v5", "Legacy Format Post", 1000, "Migrated cleanly", '["software"]', '["systems"]', "r1"],
      );
      await tx.exec(`INSERT INTO postBody (id, html, body) VALUES (?, ?, ?)`, [
        "2026-01-01-v5",
        "<p>Albatross</p>",
        "Albatross soaring over immutable storage.",
      ]);
      await tx.exec(
        `INSERT INTO thought (id, authorId, body, bodyHash, createdAt, updatedAt, private, contentRevision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ["t-pub", "a1", "Public v5 thought about telemetry", "h1", 2000, 2000, 0, "r2"],
      );
      await tx.exec(
        `INSERT INTO searchToken (id, token, itemKind, itemId, rank) VALUES (?, ?, ?, ?, ?)`,
        ["tok1", "albatross", "post", "2026-01-01-v5", 1000],
      );
    });
    pubV5.close();

    // Seed private v5 DB
    const privV5 = new MvccDatabase({ wasmModule: v5Module, adapter: v5Adapter, allowRemoteWrites: true });
    await privV5.open("s3://private");
    await privV5.withWriteTransaction(async (tx) => {
      for (const s of v5Ddl) await tx.exec(s);
      await tx.exec(
        `INSERT INTO thought (id, authorId, body, bodyHash, createdAt, updatedAt, private, contentRevision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ["t-priv", "a1", "Private v5 thought about obsidian", "h2", 3000, 3000, 1, "r3"],
      );
      await tx.exec(
        `INSERT INTO paste (id, authorId, language, title, createdAt, shared, excerpt, contentRevision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ["p-priv", "a1", "markdown", "Private Draft", 4000, 0, "draft excerpt", "r4"],
      );
      await tx.exec(`INSERT INTO pasteBody (id, body) VALUES (?, ?)`, ["p-priv", "Private draft body text"]);
    });
    privV5.close();

    // Run live Format v5 -> Format v6 migration
    const summary = await migrateV5StoreToV6({
      source: { kind: "local", dir: workDir, prefix: "" },
      outDir: workDir,
      targetPrefix: MVCC_STORAGE_PREFIX,
      v5WasmPath,
      skipEmbed: true,
      cachePath: join(workDir, "no-cache.json"),
    });

    assert.equal(summary.tableCounts.post.public, 1);
    assert.equal(summary.tableCounts.thought.public, 1);
    assert.equal(summary.tableCounts.thought.private, 1);
    assert.equal(summary.tableCounts.paste.private, 1);
    assert.equal(summary.pubSearchDocs, 2);
    assert.equal(summary.privSearchDocs, 2);

    // Verify legacy v5 head files remain completely untouched alongside `v6/`
    assert.ok(existsSync(join(workDir, "public", "meta", "head")));
    assert.ok(existsSync(join(workDir, "public", "v6", "meta", "head")));

    // Cold-query the newly migrated Format v6 store with FTS
    const v6Db = new MvccDatabase({
      wasmModule: wasmNode,
      adapter: new FsR2Adapter(workDir, MVCC_STORAGE_PREFIX),
      allowRemoteWrites: false,
    });
    try {
      await v6Db.open("s3://public");
      await v6Db.attach("s3://private", "priv");
      const pubHit = await v6Db.query<{ id: string }>(
        `SELECT id FROM main.searchDocument WHERE fts_match('main.search_doc_fts', 'albatross', 5)`,
      );
      assert.deepEqual(pubHit.map((r) => r.id), ["post:2026-01-01-v5"]);

      const privHit = await v6Db.query<{ id: string }>(
        `SELECT id FROM priv.searchDocument WHERE fts_match('priv.search_doc_fts', 'obsidian', 5)`,
      );
      assert.deepEqual(privHit.map((r) => r.id), ["thought:t-priv"]);
    } finally {
      v6Db.close();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
