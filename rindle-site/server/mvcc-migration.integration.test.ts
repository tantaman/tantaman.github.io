// End-to-end integration tests for the sqlite-mvcc dual-DB (public + private) migration:
//   - Authoritative mutations (posts, thoughts, pastes, comments, framings, auth gates)
//   - Crash-safe cross-DB visibility moves (public <-> private)
//   - Zero-GET `applyRemoteHead` browser read-your-own-writes
//   - `/api/db/*` R2 proxy access control (403 on private, 304 ETag, 206 Range)
//   - Unlisted paste capability URLs (`handleApiPasteDetail`, `/diff`, `/comments`, `/raw`)
//   - Non-admin comment mutations never leaking `heads.private`

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ulid } from "ulid";

import { framingsQuery, framingQuery } from "../src/components/Framing.queries.ts";
import { pastesQuery } from "../src/components/Paste.queries.ts";
import { postQuery } from "../src/components/PostView.queries.ts";
import { postsQuery } from "../src/components/PostCard.queries.ts";
import { searchPostsQuery, searchThoughtsQuery } from "../src/components/Search.queries.ts";
import { thoughtQuery, thoughtsQuery } from "../src/components/ThoughtCard.queries.ts";
import { MvccDatabase, splitSqlStatements } from "../src/db/mvcc-driver.ts";
import type { SqlRunner } from "../src/db/types.ts";
import { FsR2Adapter } from "./db/fs-r2-adapter.ts";
import { handleDbProxy } from "./db/r2-proxy.ts";
import { resetServerDb, withServerRead, withServerWrite } from "./db/server-db.ts";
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
  role: "user" as const,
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

    await t.test("savePost writes vertically partitioned body + searchToken and applies zero-GET head to a cold reader", async () => {
      // Open a separate read-only client handle BEFORE the mutation
      const baseAdapter = new FsR2Adapter(dir);
      let headGetsAfterWarm = 0;
      const countingAdapter = {
        getHead: async (uri: string, ifNoneMatch?: string) => {
          headGetsAfterWarm++;
          return baseAdapter.getHead(uri, ifNoneMatch);
        },
        getRange: (uri: string, key: string, off: number, len: number) => baseAdapter.getRange(uri, key, off, len),
        putObject: (uri: string, key: string, data: Uint8Array) => baseAdapter.putObject(uri, key, data),
        putHeadIfMatch: (uri: string, data: Uint8Array, expected?: string | null) =>
          baseAdapter.putHeadIfMatch(uri, data, expected),
        deleteObject: (uri: string, key: string) => baseAdapter.deleteObject(uri, key),
        listSegments: (uri: string) => baseAdapter.listSegments(uri),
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

      // Verify post detail join + searchToken search
      const detail = await runQuery(postQuery, "2026-12-14-mvcc-live", false);
      assert.equal(detail?.html, "<p>Hello MVCC World</p>");
      const list = await runQuery(postsQuery, { limit: 50 }, false);
      assert.equal(list.length, 1);
      const found = await runQuery(searchPostsQuery, { search: "xylophone", limit: 10 }, false);
      assert.equal(found.length, 1);
      assert.equal(found[0].id, "2026-12-14-mvcc-live");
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

      // Sharing moves paste + its comments into public DB
      await runAuthoritativeMutation("setPasteShared", { id: childId, shared: 1, sharedAt: 13_000 }, ADMIN);
      assert.equal((await runQuery(pastesQuery, { limit: 40 }, false)).length, 1);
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

      // Segment 206 Range read
      const segFiles = (await readdir(join(dir, "public", "seg"))).filter((f) => f.endsWith(".cow"));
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
  } finally {
    resetServerDb();
    if (prevDir === undefined) delete process.env.MVCC_R2_DIR;
    else process.env.MVCC_R2_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});
