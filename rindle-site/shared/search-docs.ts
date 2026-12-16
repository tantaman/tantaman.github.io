// Shared search document builders, FTS query sanitizer/builder, and Float32 vector codecs.
// Pure TypeScript (zero Node/React/Workers dependencies) shared across browser, Worker, and scripts.

export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";
export const EMBEDDING_DIMS = 768;
export const EMBEDDING_BYTES = EMBEDDING_DIMS * 4;

/** Maximum character budget sent to `@cf/baai/bge-base-en-v1.5` (~512-token context window). */
const MAX_EMBEDDING_CHARS = 2_000;

/**
 * Maximum cosine distance (`1 - cosine_similarity`) for vector-only hits (when FTS had no match).
 * `@cf/baai/bge-base-en-v1.5` assigns ~0.50–0.56 similarity even to weak background pairs, while
 * genuinely related topics typically sit at >= 0.60 (`dist <= 0.40`).
 */
export const MAX_SEMANTIC_ONLY_DISTANCE = 0.42;

export type SearchItemKind = "post" | "thought" | "paste";

export interface SearchDocumentInput {
  id: string;
  itemKind: SearchItemKind;
  itemId: string;
  title: string;
  meta: string;
  body: string;
  rank: number;
  contentRevision: string;
  /** Compact display metadata stored in `searchMeta` so search avoids reading base tables. */
  subtitle: string;
  date: string | null;
  color: string | null;
  language: string | null;
  snippetFallback: string;
}

export function searchDocId(kind: SearchItemKind, itemId: string): string {
  return `${kind}:${itemId}`;
}

function compactPlainText(raw: string | null | undefined, maxLen = 240): string {
  const cleaned = (raw || "")
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_m, target: string, display?: string) => display || target)
    .replace(/[#*_~>`|]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trim()}…`;
}

function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    }
  } catch {
    // Fall back to raw text if not valid JSON.
  }
  return raw.trim() ? [raw.trim()] : [];
}

export function buildPostSearchDoc(post: {
  id: string;
  title: string;
  date?: string | null;
  color?: string | null;
  description?: string | null;
  thesis?: string | null;
  tags?: string | null;
  concern?: string | null;
  body: string;
  publishedAt: number;
  contentRevision?: string | null;
}): SearchDocumentInput {
  const tags = parseStringArrayJson(post.tags);
  const concerns = parseStringArrayJson(post.concern);
  const meta = [post.description ?? "", post.thesis ?? "", ...tags, ...concerns]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" ");
  const subtitle = (post.description || post.thesis || "").trim();
  return {
    id: searchDocId("post", post.id),
    itemKind: "post",
    itemId: post.id,
    title: post.title ?? "",
    meta,
    body: post.body ?? "",
    rank: Number(post.publishedAt ?? 0),
    contentRevision: post.contentRevision || String(post.publishedAt ?? 0),
    subtitle: compactPlainText(subtitle, 240),
    date: post.date ?? null,
    color: post.color ?? null,
    language: null,
    snippetFallback: compactPlainText(subtitle || post.body, 240),
  };
}

export function buildThoughtSearchDoc(thought: {
  id: string;
  body: string;
  createdAt: number;
  color?: string | null;
  contentRevision?: string | null;
}): SearchDocumentInput {
  return {
    id: searchDocId("thought", thought.id),
    itemKind: "thought",
    itemId: thought.id,
    title: "",
    meta: "",
    body: thought.body ?? "",
    rank: Number(thought.createdAt ?? 0),
    contentRevision: thought.contentRevision || String(thought.createdAt ?? 0),
    subtitle: "",
    date: null,
    color: thought.color ?? null,
    language: null,
    snippetFallback: compactPlainText(thought.body, 280),
  };
}

export function buildPasteSearchDoc(paste: {
  id: string;
  title?: string | null;
  excerpt?: string | null;
  language?: string | null;
  body: string;
  shared?: number | null;
  sharedAt?: number | null;
  createdAt: number;
  updatedAt?: number | null;
  contentRevision?: string | null;
}): SearchDocumentInput {
  const meta = [paste.excerpt ?? "", paste.language ?? ""]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" ");
  const rank =
    Number(paste.shared ?? 0) === 1
      ? Number(paste.sharedAt ?? paste.createdAt ?? 0)
      : Number(paste.createdAt ?? 0);
  const subtitle = (paste.excerpt || "").trim();
  return {
    id: searchDocId("paste", paste.id),
    itemKind: "paste",
    itemId: paste.id,
    title: paste.title ?? "",
    meta,
    body: paste.body ?? "",
    rank,
    contentRevision: paste.contentRevision || String(paste.updatedAt ?? paste.createdAt ?? 0),
    subtitle: compactPlainText(subtitle, 240),
    date: null,
    color: null,
    language: paste.language ?? null,
    snippetFallback: compactPlainText(subtitle || paste.body, 240),
  };
}

/** Clean markdown/HTML into dense prose suitable for a 512-token embedding model. */
export function buildEmbeddingText(doc: Pick<SearchDocumentInput, "title" | "meta" | "body">): string {
  const cleanBody = (doc.body || "")
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_m, target: string, display?: string) => display || target)
    .replace(/https?:\/\/\S+/gu, " ")
    .replace(/[#*_~>`|]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  const header = [doc.title, doc.meta]
    .map((s) => (s || "").replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join(" — ");

  const combined = header && cleanBody ? `${header}\n\n${cleanBody}` : header || cleanBody;
  return combined.slice(0, MAX_EMBEDDING_CHARS).trim();
}

const EXPLICIT_FTS_SYNTAX_RE =
  /"[^"]+"|\b(?:title|meta|body):[\p{L}\p{N}_*"']|[\p{L}\p{N}_]\*|\b(?:AND|OR|NOT)\b|[()]/u;
const WORD_TOKEN_RE = /[\p{L}\p{N}]+/gu;
const FTS_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "with",
]);

/**
 * Convert raw user search input into a safe `sqlite-mvcc` FTS query string.
 *
 * - Power-user FTS syntax (quoted phrases `"..."`, boolean `AND`/`OR`/`NOT`, column filters
 *   `title:`/`meta:`/`body:`, prefix `*`, parens) is preserved after balancing stray quotes.
 * - Natural-language input drops ubiquitous English stopwords (when informative terms remain) so
 *   we never scan huge stopword posting lists, caps at 8 terms, and applies a typeahead prefix
 *   disjunction on the trailing word (`(term OR term*)`) for Porter + partial prefix matching.
 * - Returns `""` when no searchable tokens exist (e.g. punctuation-only input).
 */
export function buildFtsQuery(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return "";

  if (EXPLICIT_FTS_SYNTAX_RE.test(trimmed)) {
    // Strip unmatched trailing quote so FTS lexer never drops the phrase unexpectedly.
    const quotes = (trimmed.match(/"/g) || []).length;
    const balanced = quotes % 2 === 1 ? trimmed.replace(/"([^"]*)$/u, "$1") : trimmed;
    const cleaned = balanced.trim();
    if (cleaned) return cleaned;
  }

  const rawTokens: string[] = [];
  const seen = new Set<string>();
  for (const m of trimmed.toLowerCase().matchAll(WORD_TOKEN_RE)) {
    const tok = m[0];
    if (!tok || tok.length > 64) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      rawTokens.push(tok);
      if (rawTokens.length >= 16) break;
    }
  }
  if (rawTokens.length === 0) return "";

  const informative = rawTokens.filter((t) => !FTS_STOPWORDS.has(t));
  const tokens = (informative.length > 0 ? informative : rawTokens).slice(0, 8);

  const parts = tokens.map((tok, idx) => {
    const isLast = idx === tokens.length - 1;
    if (isLast && tok.length >= 2) {
      return `(${tok} OR ${tok}*)`;
    }
    return tok;
  });
  return parts.join(" ");
}

/**
 * Pack a numeric embedding array into an L2-normalized little-endian IEEE-754 `f32` BLOB
 * matching `sqlite-mvcc`'s canonical `vec_f32` representation.
 */
export function encodeFloat32Vector(values: ArrayLike<number>, expectedDims = EMBEDDING_DIMS): Uint8Array {
  if (values.length !== expectedDims) {
    throw new Error(`Expected ${expectedDims}-dim embedding, got ${values.length}`);
  }
  let sumSq = 0;
  for (let i = 0; i < expectedDims; i++) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) throw new Error("Embedding contains non-finite value");
    sumSq += v * v;
  }
  const invNorm = sumSq > 1e-18 ? 1 / Math.sqrt(sumSq) : 1;
  const buf = new ArrayBuffer(expectedDims * 4);
  const view = new DataView(buf);
  for (let i = 0; i < expectedDims; i++) {
    view.setFloat32(i * 4, Number(values[i]) * invNorm, true);
  }
  return new Uint8Array(buf);
}

export function isValidVectorBlob(bytes: Uint8Array | null | undefined, expectedDims = EMBEDDING_DIMS): bytes is Uint8Array {
  return bytes instanceof Uint8Array && bytes.byteLength === expectedDims * 4;
}

export function vectorToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function base64ToVector(b64: string, expectedDims = EMBEDDING_DIMS): Uint8Array | null {
  try {
    const bin = atob(b64);
    if (bin.length !== expectedDims * 4) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
