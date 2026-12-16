-- Unified SQL schema for both the `public` and `private` sqlite-mvcc databases.
-- Both databases share identical DDL so the browser and Worker can ATTACH `private` as `priv`
-- alongside `public` (`main`) for administrators while anonymous readers open only `public`.
--
-- Vertical partitioning keeps large text bodies (`postBody`, `pasteBody`) out of hot feed tables
-- so browsing posts, thoughts, framings, and paste lists touches only compact B+Tree pages over R2.

CREATE TABLE IF NOT EXISTS author (
  id TEXT NOT NULL PRIMARY KEY,
  displayName TEXT NOT NULL,
  glyph TEXT,
  color TEXT
);

CREATE TABLE IF NOT EXISTS post (
  id TEXT NOT NULL PRIMARY KEY,
  title TEXT NOT NULL,
  date TEXT,
  publishedAt REAL NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  concern TEXT NOT NULL DEFAULT '[]',
  author TEXT NOT NULL DEFAULT '[]',
  form TEXT,
  kind TEXT,
  image TEXT,
  cardImage TEXT,
  pinned REAL NOT NULL DEFAULT 0,
  readingMinutes REAL NOT NULL DEFAULT 1,
  color TEXT,
  contentRevision TEXT NOT NULL DEFAULT '',
  colorRevision TEXT,
  colorProjectionVersion TEXT,
  colorStatus TEXT NOT NULL DEFAULT 'pending',
  thesis TEXT
);

CREATE TABLE IF NOT EXISTS postBody (
  id TEXT NOT NULL PRIMARY KEY,
  html TEXT NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS postAuthor (
  id TEXT NOT NULL PRIMARY KEY,
  postId TEXT NOT NULL,
  authorId TEXT NOT NULL,
  position REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS postFacet (
  id TEXT NOT NULL PRIMARY KEY,
  postId TEXT NOT NULL,
  facet TEXT NOT NULL,
  value TEXT NOT NULL,
  position REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS postComment (
  id TEXT NOT NULL PRIMARY KEY,
  postId TEXT NOT NULL,
  authorId TEXT NOT NULL,
  authorName TEXT NOT NULL,
  parentId TEXT,
  body TEXT NOT NULL,
  createdAt REAL NOT NULL,
  deletedAt REAL
);

CREATE TABLE IF NOT EXISTS thought (
  id TEXT NOT NULL PRIMARY KEY,
  authorId TEXT NOT NULL,
  body TEXT NOT NULL,
  bodyHash TEXT NOT NULL,
  createdAt REAL NOT NULL,
  updatedAt REAL NOT NULL,
  version REAL NOT NULL DEFAULT 1,
  parentId TEXT,
  color TEXT,
  private REAL NOT NULL DEFAULT 0,
  contentRevision TEXT NOT NULL,
  colorRevision TEXT,
  colorProjectionVersion TEXT,
  colorStatus TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS thoughtHistory (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  version REAL NOT NULL,
  body TEXT NOT NULL,
  bodyHash TEXT NOT NULL,
  writtenAt REAL NOT NULL,
  replacedAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS thoughtAttachment (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  storageKey TEXT NOT NULL,
  mediaType TEXT NOT NULL,
  fileName TEXT NOT NULL,
  createdAt REAL NOT NULL,
  position REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tag (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  normalizedName TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thoughtTag (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  tagId TEXT NOT NULL,
  position REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS thoughtEdge (
  id TEXT NOT NULL PRIMARY KEY,
  sourceId TEXT NOT NULL,
  targetId TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'link',
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS project (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT,
  authorId TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  createdAt REAL NOT NULL,
  archivedAt REAL,
  private REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS projectActivity (
  id TEXT NOT NULL PRIMARY KEY,
  projectId TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS projectAttachment (
  id TEXT NOT NULL PRIMARY KEY,
  projectId TEXT NOT NULL,
  storageKey TEXT NOT NULL,
  mediaType TEXT NOT NULL,
  fileName TEXT NOT NULL,
  createdAt REAL NOT NULL,
  position REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS projectComment (
  id TEXT NOT NULL PRIMARY KEY,
  projectId TEXT NOT NULL,
  authorId TEXT NOT NULL,
  parentId TEXT,
  body TEXT NOT NULL,
  createdAt REAL NOT NULL,
  updatedAt REAL
);

CREATE TABLE IF NOT EXISTS projectItem (
  id TEXT NOT NULL PRIMARY KEY,
  projectId TEXT NOT NULL,
  itemType TEXT NOT NULL,
  itemId TEXT NOT NULL,
  role TEXT,
  position REAL,
  addedAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS task (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT,
  projectId TEXT,
  title TEXT NOT NULL,
  description TEXT,
  createdAt REAL NOT NULL,
  completedAt REAL,
  deprioritizedAt REAL,
  position REAL,
  private REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS taskDependency (
  id TEXT NOT NULL PRIMARY KEY,
  blockerTaskId TEXT NOT NULL,
  blockedTaskId TEXT NOT NULL,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS event (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  dateText TEXT NOT NULL,
  dateEpoch REAL NOT NULL,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS question (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  createdAt REAL NOT NULL,
  answeredAt REAL
);

CREATE TABLE IF NOT EXISTS location (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  latitude REAL,
  longitude REAL,
  resolvedName TEXT,
  sourceRevision TEXT NOT NULL,
  resolutionRevision TEXT,
  resolutionStatus TEXT NOT NULL DEFAULT 'pending',
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS book (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  coverUrl TEXT,
  author TEXT,
  year TEXT,
  openLibraryKey TEXT,
  metadataStatus TEXT NOT NULL DEFAULT 'pending',
  metadataProjectionVersion TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS movie (
  id TEXT NOT NULL PRIMARY KEY,
  title TEXT NOT NULL,
  normalizedTitle TEXT NOT NULL,
  description TEXT,
  posterUrl TEXT,
  year TEXT,
  tmdbId REAL,
  voteAverage REAL,
  voteCount REAL,
  metadataStatus TEXT NOT NULL DEFAULT 'pending',
  metadataProjectionVersion TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS thoughtMovie (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  movieId TEXT NOT NULL,
  description TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS album (
  id TEXT NOT NULL PRIMARY KEY,
  title TEXT NOT NULL,
  normalizedTitle TEXT NOT NULL,
  artist TEXT,
  year TEXT,
  coverUrl TEXT,
  itunesId REAL,
  genre TEXT,
  metadataStatus TEXT NOT NULL DEFAULT 'pending',
  metadataProjectionVersion TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS thoughtAlbum (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  albumId TEXT NOT NULL,
  description TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmark (
  id TEXT NOT NULL PRIMARY KEY,
  url TEXT NOT NULL,
  title TEXT,
  imageUrl TEXT,
  description TEXT,
  siteName TEXT,
  metadataStatus TEXT NOT NULL DEFAULT 'pending',
  metadataProjectionVersion TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS thoughtBookmark (
  id TEXT NOT NULL PRIMARY KEY,
  thoughtId TEXT NOT NULL,
  bookmarkId TEXT NOT NULL,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS amplification (
  id TEXT NOT NULL PRIMARY KEY,
  url TEXT NOT NULL,
  source TEXT NOT NULL,
  note TEXT,
  title TEXT,
  imageUrl TEXT,
  description TEXT,
  siteName TEXT,
  metadataStatus TEXT NOT NULL DEFAULT 'pending',
  metadataProjectionVersion TEXT,
  createdAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS framing (
  id TEXT NOT NULL PRIMARY KEY,
  authorId TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  createdAt REAL NOT NULL,
  updatedAt REAL NOT NULL,
  private REAL NOT NULL DEFAULT 0,
  defaultView TEXT NOT NULL DEFAULT 'canvas'
);

CREATE TABLE IF NOT EXISTS framingNode (
  id TEXT NOT NULL PRIMARY KEY,
  framingId TEXT NOT NULL,
  itemType TEXT NOT NULL,
  itemId TEXT NOT NULL,
  x REAL NOT NULL DEFAULT 0,
  y REAL NOT NULL DEFAULT 0,
  width REAL,
  height REAL,
  position REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS framingEdge (
  id TEXT NOT NULL PRIMARY KEY,
  framingId TEXT NOT NULL,
  sourceNodeId TEXT NOT NULL,
  targetNodeId TEXT NOT NULL,
  label TEXT,
  sourceHandle TEXT,
  targetHandle TEXT,
  kind TEXT
);

CREATE TABLE IF NOT EXISTS cluster (
  id TEXT NOT NULL PRIMARY KEY,
  label TEXT NOT NULL,
  size REAL NOT NULL DEFAULT 0,
  projectionVersion TEXT NOT NULL,
  createdAt REAL NOT NULL,
  updatedAt REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS clusterMembership (
  id TEXT NOT NULL PRIMARY KEY,
  itemKind TEXT NOT NULL,
  itemId TEXT NOT NULL,
  clusterId TEXT NOT NULL,
  rank REAL NOT NULL,
  distance REAL NOT NULL,
  title TEXT,
  preview TEXT,
  projectionVersion TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paste (
  id TEXT NOT NULL PRIMARY KEY,
  authorId TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'markdown',
  title TEXT,
  createdAt REAL NOT NULL,
  parentId TEXT,
  shared REAL NOT NULL DEFAULT 0,
  sharedAt REAL,
  excerpt TEXT NOT NULL DEFAULT '',
  contentRevision TEXT NOT NULL DEFAULT '',
  updatedAt REAL
);

CREATE TABLE IF NOT EXISTS pasteBody (
  id TEXT NOT NULL PRIMARY KEY,
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pasteAttachment (
  id TEXT NOT NULL PRIMARY KEY,
  pasteId TEXT NOT NULL,
  storageKey TEXT NOT NULL,
  mediaType TEXT NOT NULL,
  fileName TEXT NOT NULL,
  createdAt REAL NOT NULL,
  position REAL NOT NULL,
  size REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pasteFile (
  id TEXT NOT NULL PRIMARY KEY,
  fileName TEXT NOT NULL,
  mediaType TEXT NOT NULL,
  size REAL NOT NULL,
  createdAt REAL NOT NULL,
  state TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS pasteRevision (
  id TEXT NOT NULL PRIMARY KEY,
  pasteId TEXT NOT NULL,
  body TEXT NOT NULL,
  language TEXT NOT NULL,
  title TEXT,
  excerpt TEXT NOT NULL,
  savedAt REAL NOT NULL,
  authorId TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pasteComment (
  id TEXT NOT NULL PRIMARY KEY,
  pasteId TEXT NOT NULL,
  authorId TEXT NOT NULL,
  authorName TEXT NOT NULL,
  parentId TEXT,
  body TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  deletedAt INTEGER,
  anchorQuote TEXT,
  anchorPrefix TEXT,
  anchorSuffix TEXT,
  anchorStart INTEGER
);

CREATE TABLE IF NOT EXISTS searchDocument (
  docId INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  itemKind TEXT NOT NULL,
  itemId TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  rank REAL NOT NULL DEFAULT 0,
  contentRevision TEXT NOT NULL DEFAULT '',
  embedding BLOB
);

CREATE TABLE IF NOT EXISTS searchMeta (
  docId INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  itemKind TEXT NOT NULL,
  itemId TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  date TEXT,
  timestamp REAL NOT NULL DEFAULT 0,
  color TEXT,
  language TEXT,
  snippetFallback TEXT NOT NULL DEFAULT ''
);

-- Indexes
CREATE INDEX IF NOT EXISTS album_by_itunes ON album (itunesId, id);
CREATE UNIQUE INDEX IF NOT EXISTS album_normalized_title ON album (normalizedTitle);
CREATE INDEX IF NOT EXISTS album_by_created ON album (createdAt DESC, id);

CREATE INDEX IF NOT EXISTS amplification_by_created ON amplification (createdAt DESC, id);
CREATE INDEX IF NOT EXISTS amplification_by_source ON amplification (source, createdAt DESC, id);
CREATE UNIQUE INDEX IF NOT EXISTS amplification_url ON amplification (url);

CREATE INDEX IF NOT EXISTS book_by_open_library ON book (openLibraryKey, id);
CREATE INDEX IF NOT EXISTS book_by_thought ON book (thoughtId, id);
CREATE INDEX IF NOT EXISTS book_by_created ON book (createdAt DESC, id);

CREATE UNIQUE INDEX IF NOT EXISTS bookmark_url ON bookmark (url);
CREATE INDEX IF NOT EXISTS bookmark_by_created ON bookmark (createdAt DESC, id);

CREATE INDEX IF NOT EXISTS cluster_by_size ON cluster (size DESC, id);
CREATE INDEX IF NOT EXISTS cluster_membership_by_cluster ON clusterMembership (clusterId, distance, id);
CREATE INDEX IF NOT EXISTS cluster_membership_by_item ON clusterMembership (itemKind, itemId, rank, id);
CREATE UNIQUE INDEX IF NOT EXISTS cluster_membership_unique ON clusterMembership (itemKind, itemId, clusterId);

CREATE INDEX IF NOT EXISTS event_by_date ON event (dateEpoch, id);
CREATE INDEX IF NOT EXISTS event_by_thought ON event (thoughtId, id);

CREATE INDEX IF NOT EXISTS framing_by_author ON framing (authorId, updatedAt DESC, id);
CREATE INDEX IF NOT EXISTS framing_by_privacy ON framing (private, updatedAt DESC, id);
CREATE INDEX IF NOT EXISTS framing_by_updated ON framing (updatedAt DESC, id);
CREATE INDEX IF NOT EXISTS framing_edge_by_framing ON framingEdge (framingId, id);
CREATE INDEX IF NOT EXISTS framing_edge_by_source ON framingEdge (sourceNodeId, id);
CREATE INDEX IF NOT EXISTS framing_edge_by_target ON framingEdge (targetNodeId, id);
CREATE INDEX IF NOT EXISTS framing_node_by_board ON framingNode (framingId, position, id);
CREATE INDEX IF NOT EXISTS framing_node_by_framing ON framingNode (framingId, id);
CREATE INDEX IF NOT EXISTS framing_node_by_target ON framingNode (itemType, itemId, framingId, id);
CREATE UNIQUE INDEX IF NOT EXISTS framing_node_unique ON framingNode (framingId, itemType, itemId);

CREATE INDEX IF NOT EXISTS location_by_status ON location (resolutionStatus, createdAt, id);
CREATE INDEX IF NOT EXISTS location_by_thought ON location (thoughtId, id);
CREATE INDEX IF NOT EXISTS location_by_created ON location (createdAt DESC, id);

CREATE INDEX IF NOT EXISTS movie_by_tmdb ON movie (tmdbId, id);
CREATE UNIQUE INDEX IF NOT EXISTS movie_normalized_title ON movie (normalizedTitle);
CREATE INDEX IF NOT EXISTS movie_by_created ON movie (createdAt DESC, id);

CREATE INDEX IF NOT EXISTS paste_attachment_by_key ON pasteAttachment (storageKey);
CREATE INDEX IF NOT EXISTS paste_attachment_by_paste ON pasteAttachment (pasteId, position, id);
CREATE INDEX IF NOT EXISTS paste_attachment_name ON pasteAttachment (pasteId, fileName);
CREATE INDEX IF NOT EXISTS paste_by_author ON paste (authorId, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS paste_by_created ON paste (createdAt DESC, id);
CREATE INDEX IF NOT EXISTS paste_by_parent ON paste (parentId, createdAt, id);
CREATE INDEX IF NOT EXISTS paste_comment_parent ON pasteComment (parentId, createdAt, id);
CREATE INDEX IF NOT EXISTS paste_comment_thread ON pasteComment (pasteId, createdAt, id);
CREATE INDEX IF NOT EXISTS paste_file_recent ON pasteFile (state, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS paste_revision_window ON pasteRevision (pasteId, savedAt DESC, id);
CREATE INDEX IF NOT EXISTS paste_shared_feed ON paste (shared, sharedAt DESC, id);

CREATE INDEX IF NOT EXISTS post_author_by_author ON postAuthor (authorId, postId);
CREATE INDEX IF NOT EXISTS post_author_by_post ON postAuthor (postId, position, id);
CREATE INDEX IF NOT EXISTS post_comment_parent ON postComment (parentId, createdAt, id);
CREATE INDEX IF NOT EXISTS post_comment_thread ON postComment (postId, createdAt, id);
CREATE INDEX IF NOT EXISTS post_comment_window ON postComment (createdAt, id);
CREATE INDEX IF NOT EXISTS post_facet_by_post ON postFacet (postId, facet, position, id);
CREATE INDEX IF NOT EXISTS post_facet_by_value ON postFacet (facet, value, postId);
CREATE INDEX IF NOT EXISTS post_home ON post (pinned DESC, publishedAt DESC, id);
CREATE INDEX IF NOT EXISTS post_published ON post (publishedAt DESC, id);

CREATE INDEX IF NOT EXISTS project_activity_by_project ON projectActivity (projectId, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS project_attachment_by_project ON projectAttachment (projectId, position, id);
CREATE UNIQUE INDEX IF NOT EXISTS project_attachment_storage_key ON projectAttachment (storageKey);
CREATE INDEX IF NOT EXISTS project_by_author ON project (authorId, status, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS project_by_privacy ON project (private, status, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS project_by_created ON project (createdAt DESC, id);
CREATE INDEX IF NOT EXISTS project_by_thought ON project (thoughtId, id);
CREATE INDEX IF NOT EXISTS project_comment_by_parent ON projectComment (parentId, createdAt, id);
CREATE INDEX IF NOT EXISTS project_comment_by_project ON projectComment (projectId, createdAt, id);
CREATE INDEX IF NOT EXISTS project_item_by_project ON projectItem (projectId, position, addedAt, id);
CREATE INDEX IF NOT EXISTS project_item_by_target ON projectItem (itemType, itemId, projectId, id);
CREATE UNIQUE INDEX IF NOT EXISTS project_item_unique ON projectItem (projectId, itemType, itemId);

CREATE INDEX IF NOT EXISTS question_by_answered ON question (answeredAt, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS question_by_thought ON question (thoughtId, id);
CREATE INDEX IF NOT EXISTS question_by_created ON question (createdAt DESC, id);

CREATE UNIQUE INDEX IF NOT EXISTS tag_normalized_name ON tag (normalizedName);

CREATE INDEX IF NOT EXISTS task_by_privacy ON task (private, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS task_by_created ON task (createdAt DESC, id);
CREATE INDEX IF NOT EXISTS task_by_project ON task (projectId, position, createdAt, id);
CREATE INDEX IF NOT EXISTS task_by_thought ON task (thoughtId, createdAt, id);
CREATE INDEX IF NOT EXISTS task_dependency_by_blocked ON taskDependency (blockedTaskId, blockerTaskId, id);
CREATE INDEX IF NOT EXISTS task_dependency_by_blocker ON taskDependency (blockerTaskId, blockedTaskId, id);
CREATE UNIQUE INDEX IF NOT EXISTS task_dependency_unique ON taskDependency (blockerTaskId, blockedTaskId);

CREATE INDEX IF NOT EXISTS thought_album_by_album ON thoughtAlbum (albumId, thoughtId, id);
CREATE INDEX IF NOT EXISTS thought_album_by_thought ON thoughtAlbum (thoughtId, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_album_unique ON thoughtAlbum (thoughtId, albumId);
CREATE INDEX IF NOT EXISTS thought_attachment_by_thought ON thoughtAttachment (thoughtId, position, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_attachment_storage_key ON thoughtAttachment (storageKey);
CREATE INDEX IF NOT EXISTS thought_bookmark_by_bookmark ON thoughtBookmark (bookmarkId, thoughtId, id);
CREATE INDEX IF NOT EXISTS thought_bookmark_by_thought ON thoughtBookmark (thoughtId, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_bookmark_unique ON thoughtBookmark (thoughtId, bookmarkId);
CREATE INDEX IF NOT EXISTS thought_by_author ON thought (authorId, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS thought_by_body_hash ON thought (bodyHash, id);
CREATE INDEX IF NOT EXISTS thought_by_parent ON thought (parentId, createdAt, id);
CREATE INDEX IF NOT EXISTS thought_edge_by_source ON thoughtEdge (sourceId, kind, targetId, id);
CREATE INDEX IF NOT EXISTS thought_edge_by_target ON thoughtEdge (targetId, kind, sourceId, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_edge_unique ON thoughtEdge (sourceId, targetId, kind);
CREATE INDEX IF NOT EXISTS thought_feed ON thought (private, parentId, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS thought_root_feed ON thought (parentId, createdAt DESC, id);
CREATE INDEX IF NOT EXISTS thought_history_by_thought ON thoughtHistory (thoughtId, version, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_history_version ON thoughtHistory (thoughtId, version);
CREATE INDEX IF NOT EXISTS thought_movie_by_movie ON thoughtMovie (movieId, thoughtId, id);
CREATE INDEX IF NOT EXISTS thought_movie_by_thought ON thoughtMovie (thoughtId, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_movie_unique ON thoughtMovie (thoughtId, movieId);
CREATE INDEX IF NOT EXISTS thought_public_reply_window ON thought (private, createdAt, id);
CREATE INDEX IF NOT EXISTS thought_reply_window ON thought (createdAt, id);
CREATE INDEX IF NOT EXISTS thought_tag_by_tag ON thoughtTag (tagId, thoughtId, id);
CREATE INDEX IF NOT EXISTS thought_tag_by_thought ON thoughtTag (thoughtId, position, id);
CREATE UNIQUE INDEX IF NOT EXISTS thought_tag_unique ON thoughtTag (thoughtId, tagId);

CREATE INDEX IF NOT EXISTS search_doc_fts ON searchDocument
  USING fts(title, meta, body)
  WITH (tokenizer = 'porter', weights = '4.0, 2.0, 1.0');
CREATE INDEX IF NOT EXISTS search_doc_vec ON searchDocument
  USING vec_ivf(embedding)
  WITH (dims = 768, metric = 'cosine', quant = 'f16', lists = 32, nprobe = 4);
