// Integration test for paste attachments, forks, revisions, sharing moves, and cleanup
// against an isolated temporary `sqlite-mvcc` dual-DB store.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ulid } from "ulid";

import { pasteFilesQuery, pasteHistoryQuery, pasteQuery, pasteRevisionQuery } from "../src/components/Paste.queries.ts";
import { splitSqlStatements } from "../src/db/mvcc-driver.ts";
import type { SqlRunner } from "../src/db/types.ts";
import type { ThoughtAttachmentInput } from "../src/lib/attachments.ts";
import { localAttachmentPath } from "./attachment-storage.ts";
import { resetServerDb, withServerRead, withServerWrite } from "./db/server-db.ts";
import { putLocalAttachment } from "./local-attachment-upload.ts";
import { runAuthoritativeMutation } from "./mutations.ts";
import { handlePasteFile } from "./paste-file-http.ts";

const CONTENT_DDL = await readFile(new URL("../schema/content.sql", import.meta.url), "utf8");

async function initTempMvccStore(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mvcc-paste-att-"));
  process.env.MVCC_R2_DIR = dir;
  process.env.LOCAL_ATTACHMENTS_DIR = join(dir, "attachments");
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

test("paste attachment parity against sqlite-mvcc dual-DB authority and SQL queries", async (t) => {
  const prevMvccDir = process.env.MVCC_R2_DIR;
  const prevAttDir = process.env.LOCAL_ATTACHMENTS_DIR;
  const dir = await initTempMvccStore();

  const admin = {
    subject: "integration:paste-owner",
    username: "tantaman",
    displayName: "Integration",
    role: "admin" as const,
  };
  const objects: string[] = [];

  async function runQuery<TArgs, TData>(
    factory: { (args: TArgs): { def: { run: (r: SqlRunner, a: TArgs) => Promise<TData> }; args: TArgs } },
    args: TArgs,
    publicRead = false,
  ): Promise<TData> {
    const bound = factory(args);
    return withServerRead(
      (db) => {
        const runner: SqlRunner = {
          query: (sql, params) => db.query(sql, params),
          queryOne: (sql, params) => db.queryOne(sql, params),
          admin: !publicRead,
          isBrowser: false,
          capabilityRead: true,
        };
        return bound.def.run(runner, bound.args);
      },
      { includePrivate: true, fresh: true },
    );
  }

  async function file(name: string, content: string): Promise<ThoughtAttachmentInput> {
    const id = ulid();
    const storageKey = `authored/thoughts/${id}`;
    const bytes = new TextEncoder().encode(content);
    const path = await localAttachmentPath(storageKey);
    assert.ok(path);
    await putLocalAttachment(path, new Blob([bytes]).stream());
    objects.push(storageKey);
    return {
      id,
      storageKey,
      fileName: name,
      mediaType: "text/plain",
      size: bytes.length,
      createdAt: Date.now(),
      position: 0,
    };
  }

  async function create(
    body: string,
    attachments: ThoughtAttachmentInput[],
    parentId: string | null = null,
    language = "markdown",
  ) {
    const id = ulid();
    await runAuthoritativeMutation(
      "createPaste",
      {
        paste: { id, body, excerpt: body, language, title: null, createdAt: Date.now(), parentId },
        attachments,
      },
      admin,
    );
    return id;
  }

  try {
    let parent = "";
    let fork = "";
    let original!: ThoughtAttachmentInput;
    let replacement!: ThoughtAttachmentInput;

    await t.test("empty bodies stay empty, every language accepts files, and empty/no-file writes reject", async () => {
      original = await file("100% of my notes (v2).txt", "original bytes");
      parent = await create("", [original], null, "json");
      const detail = await runQuery(pasteQuery, parent);
      assert.ok(detail);
      assert.equal(detail.body, "");
      assert.equal(detail.title, original.fileName);

      await assert.rejects(() =>
        runAuthoritativeMutation(
          "createPaste",
          {
            paste: { id: ulid(), body: "", excerpt: "", language: "markdown", title: null, createdAt: Date.now(), parentId: null },
            attachments: [],
          },
          admin,
        ),
      );

      const response = await handlePasteFile(
        new Request(`http://localhost/paste/${parent}/file/${encodeURIComponent(original.fileName)}`),
        parent,
        original.fileName,
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "original bytes");

      const download = await handlePasteFile(
        new Request(`http://localhost/paste/${parent}/file/x?download`),
        parent,
        original.fileName,
      );
      assert.match(download.headers.get("Content-Disposition")!, /^attachment/);
      assert.match(download.headers.get("Cache-Control")!, /must-revalidate/);
    });

    await t.test("forks inherit references and the file browser deduplicates them", async () => {
      const before = await runQuery(pasteFilesQuery, { limit: 1_000 });
      fork = await create("", [], parent);
      assert.equal((await runQuery(pasteFilesQuery, { limit: 1_000 })).length, before.length);
      const forkDetail = await runQuery(pasteQuery, fork);
      assert.equal(forkDetail?.attachments[0]?.storageKey, original.storageKey);
    });

    await t.test("replacement keeps the parent bytes and stable filename URL intact", async () => {
      replacement = await file(original.fileName, "replacement bytes");
      await runAuthoritativeMutation("addPasteAttachments", { pasteId: fork, attachments: [replacement] }, admin);
      for (const [id, content] of [
        [parent, "original bytes"],
        [fork, "replacement bytes"],
      ]) {
        const response = await handlePasteFile(
          new Request(`http://localhost/paste/${id}/file/x`),
          id,
          original.fileName,
        );
        assert.equal(await response.text(), content);
      }
      assert.ok(await stat((await localAttachmentPath(original.storageKey))!));
    });

    await t.test("public file windows track sharing changes across main/priv without exposing unlisted files", async () => {
      const before = await runQuery(pasteFilesQuery, { limit: 1_000 }, true);
      assert.ok(!before.some((row) => row.id === replacement.storageKey));

      await runAuthoritativeMutation("setPasteShared", { id: fork, shared: 1, sharedAt: Date.now() }, admin);
      assert.ok((await runQuery(pasteFilesQuery, { limit: 1_000 }, true)).some((row) => row.id === replacement.storageKey));

      await runAuthoritativeMutation("setPasteShared", { id: fork, shared: 0, sharedAt: null }, admin);
      assert.ok(!(await runQuery(pasteFilesQuery, { limit: 1_000 }, true)).some((row) => row.id === replacement.storageKey));
    });

    await t.test("removing one reference preserves a fork; the last reference retires and deletes bytes", async () => {
      const inherited = await create("other fork", [], parent);
      await runAuthoritativeMutation("removePasteAttachment", { pasteId: parent, fileName: original.fileName }, admin);
      assert.ok(await stat((await localAttachmentPath(original.storageKey))!));

      await runAuthoritativeMutation("removePasteAttachment", { pasteId: inherited, fileName: original.fileName }, admin);
      await assert.rejects(readFile((await localAttachmentPath(original.storageKey))!), { code: "ENOENT" });
      await assert.rejects(() =>
        runAuthoritativeMutation("addPasteAttachments", { pasteId: inherited, attachments: [original] }, admin),
      );
    });

    await t.test("deleting a paste removes its file references and bytes", async () => {
      await runAuthoritativeMutation("deletePaste", { id: fork }, admin);
      await assert.rejects(stat((await localAttachmentPath(replacement.storageKey))!), { code: "ENOENT" });
    });

    await t.test("edits preserve identity, files, sharing and forks, snapshot text, and reject stale or anonymous saves", async () => {
      const attachment = await file("edit-notes.txt", "attached bytes");
      const id = await create("Original body", [attachment]);
      const childFork = await create("Independent fork", [], id);
      await runAuthoritativeMutation("setPasteShared", { id, shared: 1, sharedAt: 42 }, admin);

      const revisionId = ulid();
      const added = await file("added-during-edit.txt", "new attachment");
      const args = {
        id,
        revisionId,
        expectedRevision: "",
        updatedAt: 100,
        body: "Updated body",
        excerpt: "Updated body",
        title: "Updated",
        language: "markdown" as const,
        attachments: [added],
      };
      await runAuthoritativeMutation("editPaste", args, admin);

      const detail = await runQuery(pasteQuery, id);
      assert.equal(detail?.body, "Updated body");
      assert.equal(detail?.title, "Updated");
      assert.equal(detail?.shared, 1);
      assert.equal(detail?.contentRevision, revisionId);
      assert.equal(detail?.attachments.length, 2);

      const forkDetail = await runQuery(pasteQuery, childFork);
      assert.equal(forkDetail?.body, "Independent fork");
      assert.equal(forkDetail?.attachments.length, 1);

      const history = await runQuery(pasteHistoryQuery, { pasteId: id, limit: 40 });
      assert.equal(history.length, 1);
      assert.equal(history[0].id, revisionId);
      const rev = await runQuery(pasteRevisionQuery, { pasteId: id, id: revisionId });
      assert.equal(rev?.body, "Original body");

      // Public reads never expose edit history
      assert.equal((await runQuery(pasteHistoryQuery, { pasteId: id, limit: 40 }, true)).length, 0);
      assert.equal(await runQuery(pasteRevisionQuery, { pasteId: id, id: revisionId }, true), null);

      // Stale revision rejected
      await assert.rejects(() =>
        runAuthoritativeMutation("editPaste", { ...args, revisionId: ulid(), body: "Stale" }, admin),
      );
      // Anonymous rejected
      await assert.rejects(() =>
        runAuthoritativeMutation("editPaste", { ...args, revisionId: ulid(), expectedRevision: revisionId }, undefined),
      );

      await runAuthoritativeMutation("deletePaste", { id }, admin);
      assert.equal((await runQuery(pasteHistoryQuery, { pasteId: id, limit: 40 })).length, 0);
    });
  } finally {
    resetServerDb();
    if (prevMvccDir === undefined) delete process.env.MVCC_R2_DIR;
    else process.env.MVCC_R2_DIR = prevMvccDir;
    if (prevAttDir === undefined) delete process.env.LOCAL_ATTACHMENTS_DIR;
    else process.env.LOCAL_ATTACHMENTS_DIR = prevAttDir;
    await rm(dir, { recursive: true, force: true });
  }
});
