// Server-side semantic embedding generator backed by Cloudflare Workers AI (`@cf/baai/bge-base-en-v1.5`,
// 768 dimensions), with Cloudflare REST API fallback for local Node dev / migration scripts and
// graceful FTS-only degradation when AI credentials are not configured.

import {
  EMBEDDING_DIMS,
  EMBEDDING_MODEL,
  buildEmbeddingText,
  encodeFloat32Vector,
  type SearchDocumentInput,
} from "../shared/search-docs.ts";
import { withServerWrite } from "./db/server-db.ts";

interface WorkersAiBinding {
  run(model: string, input: { text: string[] }): Promise<{ data?: number[][] }>;
}

const FETCH_TIMEOUT_MS = 12_000;
const QUERY_CACHE_MAX = 256;
const QUERY_CACHE_TTL_MS = 10 * 60 * 1_000;

const queryVecCache = new Map<string, { vec: Uint8Array; expiresAt: number }>();

async function loadWorkersAi(): Promise<WorkersAiBinding | null> {
  try {
    const specifier = "cloudflare:workers";
    const workers = (await import(/* @vite-ignore */ specifier)) as {
      env?: { AI?: WorkersAiBinding };
    };
    return workers.env?.AI ?? null;
  } catch {
    return null;
  }
}

async function embedViaRestApi(texts: readonly string[]): Promise<number[][] | null> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) return null;

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.error(`[embeddings] Cloudflare AI REST error HTTP ${res.status}`);
    return null;
  }
  const payload = (await res.json()) as { success?: boolean; result?: { data?: number[][] } };
  if (!payload.success || !Array.isArray(payload.result?.data)) return null;
  return payload.result.data;
}

/**
 * Generate L2-normalized 768-dim `f32` vector blobs for a batch of texts.
 * Returns `null` when Workers AI is unavailable or unconfigured (caller stays in FTS-only mode).
 */
export async function embedTexts(texts: readonly string[]): Promise<Uint8Array[] | null> {
  if (texts.length === 0) return [];
  const cleaned = texts.map((t) => t.trim());
  if (cleaned.every((t) => !t)) return null;

  try {
    const ai = await loadWorkersAi();
    let rawVectors: number[][] | null = null;
    if (ai) {
      const res = await ai.run(EMBEDDING_MODEL, { text: cleaned });
      if (Array.isArray(res?.data)) rawVectors = res.data;
    } else {
      rawVectors = await embedViaRestApi(cleaned);
    }

    if (!rawVectors || rawVectors.length !== cleaned.length) return null;
    return rawVectors.map((vec) => encodeFloat32Vector(vec, EMBEDDING_DIMS));
  } catch (err) {
    console.error("[embeddings] failed to compute embeddings:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Embed a single search query with a bounded in-isolate LRU cache. */
export async function embedQueryText(rawQuery: string): Promise<Uint8Array | null> {
  const query = rawQuery.trim();
  if (query.length < 2) return null;

  const key = query.toLowerCase();
  const now = Date.now();
  const hit = queryVecCache.get(key);
  if (hit && hit.expiresAt > now) {
    queryVecCache.delete(key);
    queryVecCache.set(key, hit);
    return hit.vec;
  }
  if (hit) queryVecCache.delete(key);

  const vecs = await embedTexts([query]);
  const vec = vecs?.[0] ?? null;
  if (!vec) return null;

  if (queryVecCache.size >= QUERY_CACHE_MAX) {
    const oldest = queryVecCache.keys().next().value;
    if (oldest !== undefined) queryVecCache.delete(oldest);
  }
  queryVecCache.set(key, { vec, expiresAt: now + QUERY_CACHE_TTL_MS });
  return vec;
}

/**
 * Schedule an async post-commit embedding update for a mutated `searchDocument` row.
 * Uses `cloudflare:workers` `waitUntil` when running on Workers, and guards the UPDATE on
 * `contentRevision` so stale async embeddings never overwrite newer edits.
 */
export async function scheduleSearchEmbedding(
  schema: "main" | "priv",
  doc: Pick<SearchDocumentInput, "id" | "title" | "meta" | "body" | "contentRevision">,
): Promise<void> {
  const text = buildEmbeddingText(doc);
  if (!text) return;

  const work = (async () => {
    const vecs = await embedTexts([text]);
    const vec = vecs?.[0];
    if (!vec) return;
    await withServerWrite(async (db) => {
      const { publishedHeads } = await db.withWriteTransaction(async (tx) => {
        await tx.exec(
          `UPDATE ${schema}.searchDocument
           SET embedding = ?
           WHERE id = ? AND contentRevision = ?`,
          [vec, doc.id, doc.contentRevision],
        );
      });
      return { result: null, publishedHeads };
    });
  })().catch((err) => {
    console.error("[embeddings] post-commit searchDocument update failed:", err instanceof Error ? err.message : err);
  });

  try {
    const specifier = "cloudflare:workers";
    const workers = (await import(/* @vite-ignore */ specifier)) as {
      waitUntil?: (promise: Promise<unknown>) => void;
    };
    workers.waitUntil?.(work);
  } catch {
    void work;
  }
}
