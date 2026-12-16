import assert from "node:assert/strict";
import test from "node:test";

import {
  EMBEDDING_BYTES,
  EMBEDDING_DIMS,
  base64ToVector,
  buildEmbeddingText,
  buildFtsQuery,
  buildPasteSearchDoc,
  buildPostSearchDoc,
  buildThoughtSearchDoc,
  encodeFloat32Vector,
  isValidVectorBlob,
  searchDocId,
  vectorToBase64,
} from "./search-docs.ts";

test("buildFtsQuery handles natural language, typeahead prefixes, explicit FTS syntax, and edge cases", () => {
  assert.equal(buildFtsQuery(""), "");
  assert.equal(buildFtsQuery("   "), "");
  assert.equal(buildFtsQuery("!!! --- ???"), "");

  // Single-char word does not get a broad `a*` prefix expansion
  assert.equal(buildFtsQuery("a"), "a");

  // Natural language drops common stopwords when informative terms remain and adds `(tok OR tok*)`
  // on the trailing word for Porter + prefix matching
  assert.equal(buildFtsQuery("xylophone"), "(xylophone OR xylophone*)");
  assert.equal(buildFtsQuery("Distributed Systems"), "distributed (systems OR systems*)");
  assert.equal(buildFtsQuery("meaning crisis and technology"), "meaning crisis (technology OR technology*)");
  assert.equal(buildFtsQuery("to be or"), "to be (or OR or*)");

  // Deduplicates tokens and caps at 8 terms
  assert.equal(
    buildFtsQuery("one two two three four five six seven eight nine ten"),
    "one two three four five six seven (eight OR eight*)",
  );

  // Preserves explicit FTS operators, phrases, column filters, and prefix wildcards
  assert.equal(buildFtsQuery('"exact phrase"'), '"exact phrase"');
  assert.equal(buildFtsQuery("title:mvcc"), "title:mvcc");
  assert.equal(buildFtsQuery("rust OR zig"), "rust OR zig");
  assert.equal(buildFtsQuery("datab*"), "datab*");

  // Strips stray unbalanced trailing quote in explicit syntax
  assert.equal(buildFtsQuery('title:mvcc "unterminated'), "title:mvcc unterminated");
});

test("encodeFloat32Vector L2-normalizes little-endian f32 blobs and round-trips via base64", () => {
  const raw = new Array<number>(EMBEDDING_DIMS).fill(0);
  raw[0] = 3;
  raw[1] = 4;

  const blob = encodeFloat32Vector(raw);
  assert.equal(blob.byteLength, EMBEDDING_BYTES);
  assert.equal(isValidVectorBlob(blob), true);
  assert.equal(isValidVectorBlob(new Uint8Array(12)), false);
  assert.equal(isValidVectorBlob(null), false);

  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  assert.ok(Math.abs(view.getFloat32(0, true) - 0.6) < 1e-6);
  assert.ok(Math.abs(view.getFloat32(4, true) - 0.8) < 1e-6);
  assert.equal(view.getFloat32(8, true), 0);

  const b64 = vectorToBase64(blob);
  const decoded = base64ToVector(b64);
  assert.ok(decoded);
  assert.deepEqual(decoded, blob);

  assert.equal(base64ToVector("not-valid-base64!!!"), null);
  assert.equal(base64ToVector(btoa("too-short")), null);

  assert.throws(() => encodeFloat32Vector([1, 2, 3]), /Expected 768-dim/);
  assert.throws(() => {
    const bad = new Array<number>(EMBEDDING_DIMS).fill(0);
    bad[5] = Number.NaN;
    encodeFloat32Vector(bad);
  }, /non-finite/);
});

test("search document builders and buildEmbeddingText produce clean structured fields", () => {
  const postDoc = buildPostSearchDoc({
    id: "2026-01-01-test",
    title: "MVCC Internals",
    description: "Range reads over R2",
    thesis: "Small reads win",
    tags: JSON.stringify(["software", "systems"]),
    concern: JSON.stringify(["craft"]),
    body: "# Heading\n\n```ts\nconst ignored = 1;\n```\n\nRead [this link](https://example.com) and [[wiki-page|Wiki Label]].",
    publishedAt: 1_700_000_000_000,
    contentRevision: "rev-1",
  });

  assert.equal(postDoc.id, searchDocId("post", "2026-01-01-test"));
  assert.equal(postDoc.itemKind, "post");
  assert.equal(postDoc.meta, "Range reads over R2 Small reads win software systems craft");
  assert.equal(postDoc.subtitle, "Range reads over R2");
  assert.equal(postDoc.snippetFallback, "Range reads over R2");

  const embedText = buildEmbeddingText(postDoc);
  assert.match(embedText, /^MVCC Internals — Range reads over R2/);
  assert.match(embedText, /Read this link and Wiki Label/);
  assert.doesNotMatch(embedText, /const ignored/);
  assert.doesNotMatch(embedText, /https:\/\/example\.com/);

  const thoughtDoc = buildThoughtSearchDoc({
    id: "t1",
    body: "A short thought",
    createdAt: 42,
  });
  assert.equal(thoughtDoc.id, "thought:t1");
  assert.equal(thoughtDoc.rank, 42);

  const sharedPaste = buildPasteSearchDoc({
    id: "p1",
    title: "Snippet",
    excerpt: "hello",
    language: "typescript",
    body: "export const x = 1;",
    shared: 1,
    sharedAt: 200,
    createdAt: 100,
  });
  assert.equal(sharedPaste.id, "paste:p1");
  assert.equal(sharedPaste.rank, 200);
  assert.equal(sharedPaste.meta, "hello typescript");

  const unlistedPaste = buildPasteSearchDoc({
    id: "p2",
    body: "secret",
    shared: 0,
    sharedAt: 200,
    createdAt: 100,
  });
  assert.equal(unlistedPaste.rank, 100);
});
