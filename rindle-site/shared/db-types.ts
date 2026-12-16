// Typed row shapes for the sqlite-mvcc `public` / `private` content databases and the
// browser-local `local_explore` OPFS database. Replaces Rindle's generated `schema.gen.ts`.

export interface AuthorRow {
  id: string;
  displayName: string;
  glyph: string | null;
  color: string | null;
}

export interface PostMetaRow {
  id: string;
  title: string;
  date: string | null;
  publishedAt: number;
  description: string;
  tags: string;
  concern: string;
  author: string;
  form: string | null;
  kind: string | null;
  image: string | null;
  cardImage: string | null;
  pinned: number;
  readingMinutes: number;
  color: string | null;
  contentRevision: string;
  colorRevision: string | null;
  colorProjectionVersion: string | null;
  colorStatus: string;
  thesis: string | null;
}

export interface PostBodyRow {
  id: string;
  html: string;
  body: string;
}

export type Post = PostMetaRow & Pick<PostBodyRow, "html" | "body">;

export interface PostAuthor {
  id: string;
  postId: string;
  authorId: string;
  position: number;
}

export interface PostFacet {
  id: string;
  postId: string;
  facet: string;
  value: string;
  position: number;
}

export interface PostComment {
  id: string;
  postId: string;
  authorId: string;
  authorName: string;
  parentId: string | null;
  body: string;
  createdAt: number;
  deletedAt: number | null;
}

export interface Thought {
  id: string;
  authorId: string;
  body: string;
  bodyHash: string;
  createdAt: number;
  updatedAt: number;
  version: number;
  parentId: string | null;
  color: string | null;
  private: number;
  contentRevision: string;
  colorRevision: string | null;
  colorProjectionVersion: string | null;
  colorStatus: string;
}

export interface ThoughtHistory {
  id: string;
  thoughtId: string;
  version: number;
  body: string;
  bodyHash: string;
  writtenAt: number;
  replacedAt: number;
}

export interface ThoughtAttachment {
  id: string;
  thoughtId: string;
  storageKey: string;
  mediaType: string;
  fileName: string;
  createdAt: number;
  position: number;
}

export interface Tag {
  id: string;
  name: string;
  normalizedName: string;
}

export interface ThoughtTag {
  id: string;
  thoughtId: string;
  tagId: string;
  position: number;
}

export interface ThoughtEdge {
  id: string;
  sourceId: string;
  targetId: string;
  kind: string;
  createdAt: number;
}

export interface ProjectRow {
  id: string;
  thoughtId: string | null;
  authorId: string;
  title: string;
  description: string | null;
  status: string;
  createdAt: number;
  archivedAt: number | null;
  private: number;
}

export interface TaskRow {
  id: string;
  thoughtId: string | null;
  projectId: string | null;
  title: string;
  description: string | null;
  createdAt: number;
  completedAt: number | null;
  deprioritizedAt: number | null;
  position: number | null;
  private: number;
}

export interface TaskDependencyRow {
  id: string;
  blockerTaskId: string;
  blockedTaskId: string;
  createdAt: number;
}

export interface EventRow {
  id: string;
  thoughtId: string;
  title: string;
  description: string | null;
  dateText: string;
  dateEpoch: number;
  createdAt: number;
}

export interface QuestionRow {
  id: string;
  thoughtId: string;
  title: string;
  description: string | null;
  createdAt: number;
  answeredAt: number | null;
}

export interface LocationRow {
  id: string;
  thoughtId: string;
  title: string;
  description: string | null;
  latitude: number | null;
  longitude: number | null;
  resolvedName: string | null;
  sourceRevision: string;
  resolutionRevision: string | null;
  resolutionStatus: string;
  createdAt: number;
}

export interface BookRow {
  id: string;
  thoughtId: string;
  title: string;
  description: string | null;
  coverUrl: string | null;
  author: string | null;
  year: string | null;
  openLibraryKey: string | null;
  metadataStatus: string;
  metadataProjectionVersion: string | null;
  createdAt: number;
}

export interface MovieRow {
  id: string;
  title: string;
  normalizedTitle: string;
  description: string | null;
  posterUrl: string | null;
  year: string | null;
  tmdbId: number | null;
  voteAverage: number | null;
  voteCount: number | null;
  metadataStatus: string;
  metadataProjectionVersion: string | null;
  createdAt: number;
}

export interface ThoughtMovieRow {
  id: string;
  thoughtId: string;
  movieId: string;
  description: string | null;
  createdAt: number;
}

export interface AlbumRow {
  id: string;
  title: string;
  normalizedTitle: string;
  artist: string | null;
  year: string | null;
  coverUrl: string | null;
  itunesId: number | null;
  genre: string | null;
  metadataStatus: string;
  metadataProjectionVersion: string | null;
  createdAt: number;
}

export interface ThoughtAlbumRow {
  id: string;
  thoughtId: string;
  albumId: string;
  description: string | null;
  createdAt: number;
}

export interface BookmarkRow {
  id: string;
  url: string;
  title: string | null;
  imageUrl: string | null;
  description: string | null;
  siteName: string | null;
  metadataStatus: string;
  metadataProjectionVersion: string | null;
  createdAt: number;
}

export interface ThoughtBookmarkRow {
  id: string;
  thoughtId: string;
  bookmarkId: string;
  createdAt: number;
}

export interface Framing {
  id: string;
  authorId: string;
  name: string;
  description: string | null;
  createdAt: number;
  updatedAt: number;
  private: number;
  defaultView: string;
}

export interface FramingNode {
  id: string;
  framingId: string;
  itemType: string;
  itemId: string;
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  position: number;
}

export interface FramingEdge {
  id: string;
  framingId: string;
  sourceNodeId: string;
  targetNodeId: string;
  label: string | null;
  sourceHandle: string | null;
  targetHandle: string | null;
  kind: string | null;
}

export interface ClusterRow {
  id: string;
  label: string;
  size: number;
  projectionVersion: string;
  createdAt: number;
  updatedAt: number;
}

export interface ClusterMembershipRow {
  id: string;
  itemKind: string;
  itemId: string;
  clusterId: string;
  rank: number;
  distance: number;
  title: string | null;
  preview: string | null;
  projectionVersion: string;
}

export interface PasteMetaRow {
  id: string;
  authorId: string;
  language: string;
  title: string | null;
  createdAt: number;
  parentId: string | null;
  shared: number;
  sharedAt: number | null;
  excerpt: string;
  contentRevision: string;
  updatedAt: number | null;
}

export interface PasteBodyRow {
  id: string;
  body: string;
}

export type Paste = PasteMetaRow & Pick<PasteBodyRow, "body">;

export interface PasteAttachment {
  id: string;
  pasteId: string;
  storageKey: string;
  mediaType: string;
  fileName: string;
  createdAt: number;
  position: number;
  size: number;
}

export interface PasteFileRow {
  id: string;
  fileName: string;
  mediaType: string;
  size: number;
  createdAt: number;
  state: string;
}

export interface PasteRevisionRow {
  id: string;
  pasteId: string;
  body: string;
  language: string;
  title: string | null;
  excerpt: string;
  savedAt: number;
  authorId: string;
}

export interface PasteComment {
  id: string;
  pasteId: string;
  authorId: string;
  authorName: string;
  parentId: string | null;
  body: string;
  createdAt: number;
  deletedAt: number | null;
  anchorQuote: string | null;
  anchorPrefix: string | null;
  anchorSuffix: string | null;
  anchorStart: number | null;
}

export interface SearchDocumentRow {
  docId: number;
  id: string;
  itemKind: "post" | "thought" | "paste";
  itemId: string;
  title: string;
  meta: string;
  body: string;
  rank: number;
  contentRevision: string;
  embedding: Uint8Array | null;
}

export interface SearchMetaRow {
  docId: number;
  id: string;
  itemKind: "post" | "thought" | "paste";
  itemId: string;
  title: string;
  subtitle: string;
  date: string | null;
  timestamp: number;
  color: string | null;
  language: string | null;
  snippetFallback: string;
}

export type Author = AuthorRow;

// Browser-local OPFS Explore tables
export interface ExploreSessionRow {
  id: string;
  title: string;
  seedKind: string | null;
  seedItemId: string | null;
  seedQuery: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExploreNodeRow {
  id: string;
  sessionId: string;
  itemKind: string;
  itemId: string;
  x: number;
  y: number;
  pinned: number;
  parentNodeId: string | null;
  discoveredBy: string;
  addedAt: number;
}

export interface ExploreEdgeRow {
  id: string;
  sessionId: string;
  sourceNodeId: string;
  targetNodeId: string;
  kind: string;
  label: string | null;
  score: number | null;
  evidence: string | null;
  projectionVersion: string | null;
  accepted: number;
  addedAt: number;
}

export interface ExploreViewRow {
  id: string;
  focusedNodeId: string | null;
  selectedNodeId: string | null;
  viewportX: number;
  viewportY: number;
  zoom: number;
}
