import assert from "node:assert/strict";
import test from "node:test";

import { mutationSchemas } from "./mutation-schemas.ts";
import { uploadThoughtFiles } from "../src/lib/attachments.ts";

const thought = {
  id: "thought-with-attachments",
  body: "A thought with a file",
  bodyHash: "original-hash",
  createdAt: 1,
  updatedAt: 1,
  parentId: null,
  private: 0 as const,
  contentRevision: "original-revision",
};

test("uploaded files parse cleanly through createThought and editThought mutation schemas", async (t) => {
  const file = new File(["hello"], "notes.txt", { type: "text/plain" });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      {
        storageKey: "authored/thoughts/01K00000000000000000000000",
        mediaType: file.type,
        fileName: file.name,
      },
      { status: 201 },
    ),
  );

  const attachments = await uploadThoughtFiles([
    { id: "uploaded-file", file, previewUrl: null, createdAt: 1 },
  ]);
  // The shared uploader also serves pastes, which must retain byte sizes.
  assert.equal(attachments[0].size, file.size);

  const created = mutationSchemas.createThought.parse({
    thought,
    attachments,
    tags: [],
    edges: [],
    enrichments: {
      projects: [],
      tasks: [],
      taskDependencies: [],
      events: [],
      questions: [],
      locations: [],
      movies: [],
      books: [],
      albums: [],
    },
  });
  assert.equal(created.attachments.length, 1);
  assert.equal(created.attachments[0].storageKey, attachments[0].storageKey);
  assert.equal(created.attachments[0].fileName, file.name);

  for (const bodyChanged of [false, true]) {
    const edited = mutationSchemas.editThought.parse({
      id: thought.id,
      expectedVersion: 1,
      historyId: "thought-history",
      body: bodyChanged ? "Revised thought" : thought.body,
      bodyHash: bodyChanged ? "revised-hash" : thought.bodyHash,
      updatedAt: 2,
      contentRevision: "revised-revision",
      tags: [],
      attachments,
    });
    assert.equal(edited.attachments.length, 1);
    assert.equal(edited.attachments[0].storageKey, attachments[0].storageKey);
  }
});
