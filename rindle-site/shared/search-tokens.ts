// Deterministic word tokenization for prefix search over R2 without FTS5.
// Stored in `searchToken(id, token, itemKind, itemId, rank)` in both `public` and `private` DBs.
// Queries use B+Tree range scans (`token >= ? AND token < ?`) on `search_token_lookup`, then verify
// exact substring/phrase matches against the candidate rows.

const MAX_TOKENS_PER_ITEM = 250;
const MIN_TOKEN_LEN = 2;
const MAX_TOKEN_LEN = 32;

const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const NOISE_TOKEN_RE = /^(?:\d{5,}|[0-9a-f]{10,}|[a-z]*\d{4,}[a-z\d]*)$/;

export type SearchItemKind = "post" | "thought" | "paste";

/** Extract unique normalized lowercase word tokens from one or more text fields. */
export function extractSearchTokens(...texts: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    const lower = text.toLowerCase();
    for (const match of lower.matchAll(TOKEN_RE)) {
      const tok = match[0];
      if (tok.length < MIN_TOKEN_LEN || tok.length > MAX_TOKEN_LEN) continue;
      if (NOISE_TOKEN_RE.test(tok)) continue;
      seen.add(tok);
      if (seen.size >= MAX_TOKENS_PER_ITEM) return [...seen];
    }
  }
  return [...seen];
}

/** Extract normalized search query prefix tokens (capped at 8 terms). */
export function querySearchTokens(search: string): string[] {
  const seen = new Set<string>();
  const lower = search.trim().toLowerCase();
  for (const match of lower.matchAll(TOKEN_RE)) {
    const tok = match[0];
    if (tok.length < MIN_TOKEN_LEN) continue;
    seen.add(tok.length > MAX_TOKEN_LEN ? tok.slice(0, MAX_TOKEN_LEN) : tok);
    if (seen.size >= 8) break;
  }
  return [...seen];
}

/** Compute the exclusive upper bound for a UTF-8 prefix range scan (`token >= prefix AND token < upper`). */
export function prefixUpperBound(prefix: string): string {
  if (!prefix) return "\uffff";
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

/** Deterministic primary key for a `searchToken` row so inserts/deletes are idempotent. */
export function searchTokenId(itemKind: SearchItemKind, itemId: string, token: string): string {
  return `${itemKind}:${itemId}:${token}`;
}
