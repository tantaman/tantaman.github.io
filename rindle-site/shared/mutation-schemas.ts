// Zod validation schemas and TypeScript argument types for every write mutation.
// Shared between the browser client (`POST /api/mutate`) and the Cloudflare Worker mutation authority.

import { z } from "zod";
import { ITEM_KINDS } from "./item-kinds.ts";

const nullableText = (max: number) => z.string().max(max).nullable();
const stableId = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim() === value, "IDs must not have surrounding whitespace.");
const revision = z.string().min(1).max(200);
const timestamp = z.number().finite().nonnegative();
const storedFlag = z.number().int().min(0).max(1);

export const pasteLanguages = [
  "markdown",
  "plaintext",
  "javascript",
  "typescript",
  "jsx",
  "tsx",
  "python",
  "rust",
  "html",
  "css",
  "json",
  "sql",
] as const;
export type PasteLanguage = (typeof pasteLanguages)[number];

export const savePostArgs = z.object({
  post: z.object({
    id: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(300),
    date: nullableText(10),
    publishedAt: z.number().finite(),
    description: z.string().max(2_000),
    thesis: nullableText(2_000),
    tags: z.string().max(20_000),
    concern: z.string().max(20_000),
    form: nullableText(100),
    kind: nullableText(100),
    image: nullableText(2_000),
    html: z.string().max(1_000_000),
    body: z.string().max(500_000),
    cardImage: nullableText(2_000),
    pinned: z.number().int().min(0).max(1),
    readingMinutes: z.number().int().min(1).max(10_000),
    color: nullableText(100),
    contentRevision: z.string().min(1).max(100),
    colorRevision: nullableText(100),
    colorProjectionVersion: nullableText(100),
    colorStatus: z.string().min(1).max(30),
  }),
  facets: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        facet: z.enum(["tag", "concern"]),
        value: z.string().trim().min(1).max(200),
        position: z.number().int().min(0),
      }),
    )
    .max(200),
  postAuthorId: z.string().min(1).max(100),
});
export type SavePostArgs = z.infer<typeof savePostArgs>;

export const deletePostArgs = z.object({
  id: z.string().trim().min(1).max(200),
});
export type DeletePostArgs = z.infer<typeof deletePostArgs>;

export const pasteAttachmentArg = z.object({
  id: stableId,
  storageKey: z.string().max(2_000).regex(/^(?:authored\/(?:thoughts|pastes)\/[0-9A-HJKMNP-TV-Z]{26}|pastes\/[^/]+\/.+)$/),
  mediaType: z.string().min(1).max(500),
  fileName: z.string().min(1).max(1_000),
  createdAt: timestamp,
  position: z.number().int().min(0),
  size: z.number().int().nonnegative(),
});
export type PasteAttachmentArg = z.infer<typeof pasteAttachmentArg>;

export const addPasteAttachmentsArgs = z.object({
  pasteId: stableId,
  attachments: z.array(pasteAttachmentArg).min(1).max(100),
});
export type AddPasteAttachmentsArgs = z.infer<typeof addPasteAttachmentsArgs>;

export const removePasteAttachmentArgs = z.object({
  pasteId: stableId,
  fileName: z.string().min(1).max(1_000),
});
export type RemovePasteAttachmentArgs = z.infer<typeof removePasteAttachmentArgs>;

export const createPasteArgs = z.object({
  attachments: z.array(pasteAttachmentArg).max(100).optional(),
  paste: z.object({
    id: stableId,
    body: z.string().max(1_000_000),
    excerpt: z.string().max(500),
    language: z.enum(pasteLanguages),
    title: nullableText(300),
    createdAt: timestamp,
    parentId: stableId.nullable(),
  }),
});
export type CreatePasteArgs = z.infer<typeof createPasteArgs>;

export const editPasteArgs = z.object({
  id: stableId,
  revisionId: stableId,
  expectedRevision: z.string().max(500),
  updatedAt: timestamp,
  body: z.string().max(1_000_000),
  excerpt: z.string().max(500),
  language: z.enum(pasteLanguages),
  title: nullableText(300),
  attachments: z.array(pasteAttachmentArg).max(100),
});
export type EditPasteArgs = z.infer<typeof editPasteArgs>;

export const setPasteSharedArgs = z
  .object({
    id: stableId,
    shared: storedFlag,
    sharedAt: timestamp.nullable(),
  })
  .superRefine((args, ctx) => {
    if ((args.shared === 1) !== (args.sharedAt !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["sharedAt"],
        message: "A shared paste needs a sharing timestamp; an unshared paste must clear it.",
      });
    }
  });
export type SetPasteSharedArgs = z.infer<typeof setPasteSharedArgs>;

export const deletePasteArgs = z.object({ id: stableId });
export type DeletePasteArgs = z.infer<typeof deletePasteArgs>;

export const createPostCommentArgs = z.object({
  comment: z.object({
    id: stableId,
    postId: z.string().trim().min(1).max(200),
    authorName: z
      .string()
      .min(1)
      .max(200)
      .refine((value) => value === value.trim(), "Author name must not have surrounding whitespace."),
    parentId: stableId.nullable(),
    body: z
      .string()
      .max(10_000)
      .refine((value) => value.trim().length > 0, "Comment body is required."),
    createdAt: timestamp,
  }),
});
export type CreatePostCommentArgs = z.infer<typeof createPostCommentArgs>;

export const deletePostCommentArgs = z.object({
  id: stableId,
  deletedAt: timestamp,
});
export type DeletePostCommentArgs = z.infer<typeof deletePostCommentArgs>;

export const pasteCommentAnchor = z.object({
  quote: z.string().min(1).max(2_000).refine((value) => value.trim().length > 0),
  prefix: z.string().max(64),
  suffix: z.string().max(64),
  start: z.number().int().min(0),
});
export type PasteCommentAnchor = z.infer<typeof pasteCommentAnchor>;

export const createPasteCommentArgs = z.object({
  comment: z.object({
    id: stableId,
    pasteId: z.string().trim().min(1).max(500),
    authorName: z.string().min(1).max(200).refine((value) => value === value.trim()),
    parentId: stableId.nullable(),
    body: z.string().max(10_000).refine((value) => value.trim().length > 0),
    createdAt: timestamp,
    anchor: pasteCommentAnchor.nullable().default(null),
  }),
});
export type CreatePasteCommentArgs = z.infer<typeof createPasteCommentArgs>;

export const deletePasteCommentArgs = deletePostCommentArgs;
export type DeletePasteCommentArgs = z.infer<typeof deletePasteCommentArgs>;

const thoughtTagArg = z.object({
  id: stableId,
  tagId: stableId,
  name: z.string().min(1).max(200),
  normalizedName: z.string().min(1).max(200),
  position: z.number().int().min(0),
});

const thoughtAttachmentArg = z.object({
  id: stableId,
  storageKey: z.string().min(1).max(2_000),
  mediaType: z.string().min(1).max(500),
  fileName: z.string().min(1).max(1_000),
  createdAt: timestamp,
  position: z.number().int().min(0),
});

const thoughtEdgeArg = z.object({
  id: stableId,
  targetId: stableId,
  kind: z.string().min(1).max(100),
  createdAt: timestamp,
});

const structuredTitle = z.string().trim().min(1).max(2_000);
const structuredDescription = nullableText(100_000);
const titledEnrichmentArg = z.object({
  id: stableId,
  title: structuredTitle,
  description: structuredDescription,
  createdAt: timestamp,
});
const eventEnrichmentArg = titledEnrichmentArg.extend({
  dateText: z.string().trim().min(1).max(100),
  dateEpoch: timestamp,
});
const locationEnrichmentArg = titledEnrichmentArg.extend({
  sourceRevision: revision,
});
const normalizedMediaEnrichmentArg = titledEnrichmentArg.extend({
  linkId: stableId,
  normalizedTitle: z.string().trim().min(1).max(2_000),
});

export const updateMovieArgs = z.object({
  id: stableId,
  title: structuredTitle,
  normalizedTitle: z.string().trim().min(1).max(2_000),
  tmdbId: z.number().int().positive().nullable(),
});
export type UpdateMovieArgs = z.infer<typeof updateMovieArgs>;

const taskDependencyArg = z.object({
  id: stableId,
  blockerTaskId: stableId,
  blockedTaskId: stableId,
  createdAt: timestamp,
});
const thoughtEnrichmentArgs = z.object({
  projects: z.array(titledEnrichmentArg).max(200),
  tasks: z.array(titledEnrichmentArg).max(200),
  taskDependencies: z.array(taskDependencyArg).max(10_000),
  events: z.array(eventEnrichmentArg).max(200),
  questions: z.array(titledEnrichmentArg).max(200),
  locations: z.array(locationEnrichmentArg).max(200),
  movies: z.array(normalizedMediaEnrichmentArg).max(200),
  books: z.array(titledEnrichmentArg).max(200),
  albums: z.array(normalizedMediaEnrichmentArg).max(200),
});

export const createThoughtArgs = z
  .object({
    thought: z.object({
      id: stableId,
      body: z.string().max(500_000).refine((value) => value.trim().length > 0, "Body is required."),
      bodyHash: revision,
      createdAt: timestamp,
      updatedAt: timestamp,
      parentId: stableId.nullable(),
      private: storedFlag,
      contentRevision: revision,
    }),
    tags: z.array(thoughtTagArg).max(200),
    attachments: z.array(thoughtAttachmentArg).max(100),
    edges: z.array(thoughtEdgeArg).max(500),
    enrichments: thoughtEnrichmentArgs,
  })
  .superRefine((args, ctx) => {
    if (args.thought.updatedAt !== args.thought.createdAt) {
      ctx.addIssue({ code: "custom", path: ["thought", "updatedAt"], message: "A new thought's timestamps must match." });
    }
    const ids = new Set<string>();
    for (const [group, rows] of [
      ["tags", args.tags],
      ["attachments", args.attachments],
      ["edges", args.edges],
    ] as const) {
      for (let index = 0; index < rows.length; index++) {
        const id = rows[index].id;
        if (ids.has(id)) ctx.addIssue({ code: "custom", path: [group, index, "id"], message: "Row ids must be unique within a thought mutation." });
        ids.add(id);
      }
    }
    for (const [group, rows] of Object.entries(args.enrichments)) {
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index] as { id: string; linkId?: string };
        for (const field of ["id", "linkId"] as const) {
          const id = field in row ? row[field] : undefined;
          if (typeof id !== "string") continue;
          if (ids.has(id)) {
            ctx.addIssue({
              code: "custom",
              path: ["enrichments", group, index, field],
              message: "Row ids must be unique within a thought mutation.",
            });
          }
          ids.add(id);
        }
      }
    }
    const tagIds = new Set<string>();
    for (let index = 0; index < args.tags.length; index++) {
      const input = args.tags[index];
      if (input.tagId !== input.normalizedName) {
        ctx.addIssue({ code: "custom", path: ["tags", index, "tagId"], message: "tagId must be the normalized tag name." });
      }
      if (tagIds.has(input.tagId)) ctx.addIssue({ code: "custom", path: ["tags", index, "tagId"], message: "A tag may occur only once per thought." });
      tagIds.add(input.tagId);
    }
    const edgeKeys = new Set<string>();
    for (let index = 0; index < args.edges.length; index++) {
      const input = args.edges[index];
      if (input.targetId === args.thought.id) {
        ctx.addIssue({ code: "custom", path: ["edges", index, "targetId"], message: "A thought cannot link to itself." });
      }
      const key = `${input.targetId}\u0000${input.kind}`;
      if (edgeKeys.has(key)) ctx.addIssue({ code: "custom", path: ["edges", index], message: "Duplicate thought edge." });
      edgeKeys.add(key);
    }
    const taskIds = new Set(args.enrichments.tasks.map((row) => row.id));
    const dependencyKeys = new Set<string>();
    for (let index = 0; index < args.enrichments.taskDependencies.length; index++) {
      const dependency = args.enrichments.taskDependencies[index];
      if (!taskIds.has(dependency.blockedTaskId)) {
        ctx.addIssue({
          code: "custom",
          path: ["enrichments", "taskDependencies", index, "blockedTaskId"],
          message: "A captured dependency must target a task in the same mutation.",
        });
      }
      const key = `${dependency.blockerTaskId}\u0000${dependency.blockedTaskId}`;
      if (dependencyKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["enrichments", "taskDependencies", index],
          message: "Duplicate captured task dependency.",
        });
      }
      dependencyKeys.add(key);
    }
    for (let index = 0; index < args.enrichments.locations.length; index++) {
      if (args.enrichments.locations[index].sourceRevision !== args.thought.contentRevision) {
        ctx.addIssue({
          code: "custom",
          path: ["enrichments", "locations", index, "sourceRevision"],
          message: "Location sourceRevision must match the thought content revision.",
        });
      }
    }
    for (const group of ["movies", "albums"] as const) {
      const normalizedTitles = new Set<string>();
      for (let index = 0; index < args.enrichments[group].length; index++) {
        const normalizedTitle = args.enrichments[group][index].normalizedTitle;
        if (normalizedTitles.has(normalizedTitle)) {
          ctx.addIssue({
            code: "custom",
            path: ["enrichments", group, index, "normalizedTitle"],
            message: "A normalized media title may occur only once per thought.",
          });
        }
        normalizedTitles.add(normalizedTitle);
      }
    }
  });
export type CreateThoughtArgs = z.infer<typeof createThoughtArgs>;

export const editThoughtArgs = z
  .object({
    id: stableId,
    expectedVersion: z.number().int().min(1),
    historyId: stableId,
    body: z.string().max(500_000).refine((value) => value.trim().length > 0, "Body is required."),
    bodyHash: revision,
    updatedAt: timestamp,
    contentRevision: revision,
    private: storedFlag.optional(),
    tags: z.array(thoughtTagArg).max(200),
    attachments: z.array(thoughtAttachmentArg).max(100),
  })
  .superRefine((args, ctx) => {
    const ids = new Set<string>();
    const tagIds = new Set<string>();
    for (let index = 0; index < args.tags.length; index++) {
      const input = args.tags[index];
      if (input.tagId !== input.normalizedName) {
        ctx.addIssue({ code: "custom", path: ["tags", index, "tagId"], message: "tagId must be the normalized tag name." });
      }
      if (tagIds.has(input.tagId)) ctx.addIssue({ code: "custom", path: ["tags", index, "tagId"], message: "A tag may occur only once per thought." });
      tagIds.add(input.tagId);
      if (ids.has(input.id)) ctx.addIssue({ code: "custom", path: ["tags", index, "id"], message: "Row ids must be unique within a thought mutation." });
      ids.add(input.id);
    }
    for (let index = 0; index < args.attachments.length; index++) {
      const input = args.attachments[index];
      if (ids.has(input.id)) ctx.addIssue({ code: "custom", path: ["attachments", index, "id"], message: "Row ids must be unique within a thought mutation." });
      ids.add(input.id);
    }
  });
export type EditThoughtArgs = z.infer<typeof editThoughtArgs>;

export const deleteThoughtArgs = z.object({ id: stableId });
export type DeleteThoughtArgs = z.infer<typeof deleteThoughtArgs>;

export const updateTaskStateArgs = z
  .object({
    id: stableId,
    completedAt: timestamp.nullable().optional(),
    deprioritizedAt: timestamp.nullable().optional(),
  })
  .refine(
    (args) => args.completedAt !== undefined || args.deprioritizedAt !== undefined,
    "At least one task state field is required.",
  );
export type UpdateTaskStateArgs = z.infer<typeof updateTaskStateArgs>;

export const updateQuestionStateArgs = z.object({
  id: stableId,
  answeredAt: timestamp.nullable(),
});
export type UpdateQuestionStateArgs = z.infer<typeof updateQuestionStateArgs>;

export const updateProjectStatusArgs = z.object({
  id: stableId,
  status: z.enum(["draft", "active", "archived"]),
  archivedAt: timestamp.nullable(),
});
export type UpdateProjectStatusArgs = z.infer<typeof updateProjectStatusArgs>;

const framingName = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => value === value.trim(), "Framing names must not have surrounding whitespace.");
const framingDescription = z.string().max(20_000).nullable();
const framingItemType = z.enum(ITEM_KINDS);
const framingView = z.enum(["canvas", "board"]);
const coordinate = z.number().finite().min(-10_000_000).max(10_000_000);
const orderKey = z.number().finite().min(-1e15).max(1e15);

const framingNodeArg = z.object({
  id: stableId,
  framingId: stableId,
  itemType: framingItemType,
  position: orderKey.optional(),
  itemId: stableId,
  x: coordinate,
  y: coordinate,
  width: coordinate.nonnegative().nullable(),
  height: coordinate.nonnegative().nullable(),
});

const framingEdgeArg = z.object({
  id: stableId,
  framingId: stableId,
  sourceNodeId: stableId,
  targetNodeId: stableId,
  label: nullableText(2_000),
  sourceHandle: nullableText(100),
  targetHandle: nullableText(100),
  kind: nullableText(100),
});

export const createFramingArgs = z
  .object({
    framing: z.object({
      id: stableId,
      name: framingName,
      description: framingDescription,
      private: storedFlag,
      defaultView: framingView.optional(),
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  })
  .refine(
    ({ framing: value }) => value.updatedAt === value.createdAt,
    { path: ["framing", "updatedAt"], message: "A new framing's timestamps must match." },
  );
export type CreateFramingArgs = z.infer<typeof createFramingArgs>;

export const updateFramingArgs = z
  .object({
    id: stableId,
    name: framingName.optional(),
    description: framingDescription.optional(),
    private: storedFlag.optional(),
    defaultView: framingView.optional(),
    updatedAt: timestamp,
  })
  .refine(
    (args) =>
      args.name !== undefined ||
      args.description !== undefined ||
      args.private !== undefined ||
      args.defaultView !== undefined,
    "At least one framing field is required.",
  );
export type UpdateFramingArgs = z.infer<typeof updateFramingArgs>;

export const deleteFramingArgs = z.object({ id: stableId });
export type DeleteFramingArgs = z.infer<typeof deleteFramingArgs>;

export const addFramingNodeArgs = z.object({ node: framingNodeArg, updatedAt: timestamp });
export type AddFramingNodeArgs = z.infer<typeof addFramingNodeArgs>;

export const removeFramingNodeArgs = z.object({ framingId: stableId, id: stableId, updatedAt: timestamp });
export type RemoveFramingNodeArgs = z.infer<typeof removeFramingNodeArgs>;

export const updateFramingNodesArgs = z.object({
  framingId: stableId,
  updatedAt: timestamp,
  nodes: z
    .array(
      z.object({
        id: stableId,
        x: coordinate,
        y: coordinate,
        width: coordinate.nonnegative().nullable().optional(),
        height: coordinate.nonnegative().nullable().optional(),
      }),
    )
    .min(1)
    .max(1_000),
});
export type UpdateFramingNodesArgs = z.infer<typeof updateFramingNodesArgs>;

export const reorderFramingNodesArgs = z.object({
  framingId: stableId,
  updatedAt: timestamp,
  nodes: z
    .array(
      z.object({
        id: stableId,
        position: orderKey,
      }),
    )
    .min(1)
    .max(1_000),
});
export type ReorderFramingNodesArgs = z.infer<typeof reorderFramingNodesArgs>;

export const createFramingEdgeArgs = z.object({ edge: framingEdgeArg, updatedAt: timestamp });
export type CreateFramingEdgeArgs = z.infer<typeof createFramingEdgeArgs>;

export const updateFramingEdgeArgs = z.object({
  framingId: stableId,
  id: stableId,
  label: nullableText(2_000),
  updatedAt: timestamp,
});
export type UpdateFramingEdgeArgs = z.infer<typeof updateFramingEdgeArgs>;

export const deleteFramingEdgeArgs = z.object({ framingId: stableId, id: stableId, updatedAt: timestamp });
export type DeleteFramingEdgeArgs = z.infer<typeof deleteFramingEdgeArgs>;

export const importFramingArgs = z
  .object({
    framing: z.object({
      id: stableId,
      name: framingName,
      description: framingDescription,
      private: storedFlag,
      defaultView: framingView.optional(),
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    nodes: z.array(framingNodeArg).max(1_000),
    edges: z.array(framingEdgeArg).max(5_000),
  })
  .superRefine((args, ctx) => {
    if (args.framing.createdAt !== args.framing.updatedAt) {
      ctx.addIssue({ code: "custom", path: ["framing", "updatedAt"], message: "A new framing's timestamps must match." });
    }
    const nodeIds = new Set<string>();
    const itemKeys = new Set<string>();
    for (let index = 0; index < args.nodes.length; index++) {
      const node = args.nodes[index];
      if (node.framingId !== args.framing.id) {
        ctx.addIssue({ code: "custom", path: ["nodes", index, "framingId"], message: "Imported nodes must belong to the imported framing." });
      }
      if (nodeIds.has(node.id)) {
        ctx.addIssue({ code: "custom", path: ["nodes", index, "id"], message: "Imported node ids must be unique." });
      }
      nodeIds.add(node.id);
      const itemKey = `${node.itemType}:${node.itemId}`;
      if (itemKeys.has(itemKey)) {
        ctx.addIssue({ code: "custom", path: ["nodes", index, "itemId"], message: "An item may occur only once in a framing." });
      }
      itemKeys.add(itemKey);
    }
    const edgeIds = new Set<string>();
    for (let index = 0; index < args.edges.length; index++) {
      const edge = args.edges[index];
      if (edge.framingId !== args.framing.id) {
        ctx.addIssue({ code: "custom", path: ["edges", index, "framingId"], message: "Imported edges must belong to the imported framing." });
      }
      if (edgeIds.has(edge.id)) {
        ctx.addIssue({ code: "custom", path: ["edges", index, "id"], message: "Imported edge ids must be unique." });
      }
      edgeIds.add(edge.id);
      if (!nodeIds.has(edge.sourceNodeId) || !nodeIds.has(edge.targetNodeId)) {
        ctx.addIssue({ code: "custom", path: ["edges", index], message: "Imported edges must connect imported nodes." });
      }
    }
  });
export type ImportFramingArgs = z.infer<typeof importFramingArgs>;

export const mutationSchemas = {
  savePost: savePostArgs,
  deletePost: deletePostArgs,
  createPostComment: createPostCommentArgs,
  deletePostComment: deletePostCommentArgs,
  createPasteComment: createPasteCommentArgs,
  deletePasteComment: deletePasteCommentArgs,
  createPaste: createPasteArgs,
  addPasteAttachments: addPasteAttachmentsArgs,
  editPaste: editPasteArgs,
  removePasteAttachment: removePasteAttachmentArgs,
  setPasteShared: setPasteSharedArgs,
  deletePaste: deletePasteArgs,
  createThought: createThoughtArgs,
  updateMovie: updateMovieArgs,
  editThought: editThoughtArgs,
  updateTaskState: updateTaskStateArgs,
  updateQuestionState: updateQuestionStateArgs,
  updateProjectStatus: updateProjectStatusArgs,
  createFraming: createFramingArgs,
  updateFraming: updateFramingArgs,
  deleteFraming: deleteFramingArgs,
  addFramingNode: addFramingNodeArgs,
  removeFramingNode: removeFramingNodeArgs,
  updateFramingNodes: updateFramingNodesArgs,
  reorderFramingNodes: reorderFramingNodesArgs,
  createFramingEdge: createFramingEdgeArgs,
  updateFramingEdge: updateFramingEdgeArgs,
  deleteFramingEdge: deleteFramingEdgeArgs,
  importFraming: importFramingArgs,
  deleteThought: deleteThoughtArgs,
} as const;

export type MutationName = keyof typeof mutationSchemas;
export type MutationArgsMap = {
  [K in MutationName]: z.infer<(typeof mutationSchemas)[K]>;
};
