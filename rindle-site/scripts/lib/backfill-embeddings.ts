// Batch embedding generator + local disk cache for migration and backfill scripts.
// Uses Cloudflare Workers AI REST API (`@cf/baai/bge-base-en-v1.5`, 768 dims) when
// `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are present in the environment.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  EMBEDDING_DIMS,
  EMBEDDING_MODEL,
  base64ToVector,
  buildEmbeddingText,
  encodeFloat32Vector,
  vectorToBase64,
  type SearchDocumentInput,
} from "../../shared/search-docs.ts";

const BATCH_SIZE = 50;
const DEFAULT_CACHE_PATH = path.resolve(".embeddings-v6-cache.json");

interface CacheEntry {
  textHash: string;
  vectorB64: string;
}

type CacheFile = Record<string, CacheEntry>;

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function loadCache(cachePath: string): CacheFile {
  if (!fs.existsSync(cachePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as CacheFile) : {};
  } catch {
    return {};
  }
}

function saveCache(cachePath: string, cache: CacheFile): void {
  const tmp = `${cachePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cache));
  fs.renameSync(tmp, cachePath);
}

async function embedBatchViaCloudflare(
  accountId: string,
  apiToken: string,
  texts: readonly string[],
): Promise<Uint8Array[]> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Cloudflare AI API error HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const payload = (await res.json()) as {
    success?: boolean;
    errors?: unknown;
    result?: { data?: number[][] };
  };
  if (!payload.success || !Array.isArray(payload.result?.data)) {
    throw new Error(`Cloudflare AI API failed: ${JSON.stringify(payload.errors)}`);
  }
  return payload.result.data.map((vec) => encodeFloat32Vector(vec, EMBEDDING_DIMS));
}

interface WranglerAiBinding {
  run(model: string, inputs: { text: string[] }): Promise<{ data?: number[][] }>;
}

async function withWranglerAiProxy<T>(fn: (ai: WranglerAiBinding) => Promise<T>): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wrangler-ai-embed-"));
  const cfgPath = path.join(tmpDir, "wrangler.jsonc");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      name: "tantamanlands",
      compatibility_date: "2026-07-21",
      ai: { binding: "AI", remote: true },
    }),
  );
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{ AI: WranglerAiBinding }>({
    configPath: cfgPath,
    remoteBindings: true,
    persist: false,
  });
  try {
    return await fn(proxy.env.AI);
  } finally {
    await proxy.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function embedBatchViaWranglerAi(
  ai: WranglerAiBinding,
  texts: readonly string[],
): Promise<Uint8Array[]> {
  const result = await ai.run(EMBEDDING_MODEL, { text: [...texts] });
  if (!Array.isArray(result?.data) || result.data.length !== texts.length) {
    throw new Error(`Workers AI binding returned unexpected embedding payload`);
  }
  return result.data.map((vec) => encodeFloat32Vector(vec, EMBEDDING_DIMS));
}

export interface ComputeEmbeddingsOptions {
  skipEmbed?: boolean;
  cachePath?: string;
}

/**
 * Compute (or load from cache) 768-dim `f32` embedding blobs for a set of `SearchDocumentInput`s.
 * - Always reuses valid cached embeddings from `.embeddings-v6-cache.json`.
 * - When `!skipEmbed`: uses `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` REST API if set,
 *   otherwise connects to Cloudflare Workers AI via Wrangler's logged-in OAuth session
 *   (`getPlatformProxy({ remoteBindings: true })`) — no API token required.
 */
export async function computeSearchEmbeddings(
  docs: readonly Pick<SearchDocumentInput, "id" | "title" | "meta" | "body">[],
  opts: ComputeEmbeddingsOptions = {},
): Promise<Map<string, Uint8Array>> {
  const cachePath = opts.cachePath ?? DEFAULT_CACHE_PATH;
  const cache = loadCache(cachePath);
  const out = new Map<string, Uint8Array>();

  const pending: Array<{ id: string; text: string; textHash: string }> = [];
  for (const doc of docs) {
    const text = buildEmbeddingText(doc);
    if (!text) continue;
    const textHash = hashText(text);
    const cached = cache[doc.id];
    if (cached && cached.textHash === textHash) {
      const vec = base64ToVector(cached.vectorB64, EMBEDDING_DIMS);
      if (vec) {
        out.set(doc.id, vec);
        continue;
      }
    }
    pending.push({ id: doc.id, text, textHash });
  }

  if (pending.length === 0) {
    if (out.size > 0) console.log(`  Embeddings: reused ${out.size} cached vectors (0 API calls)`);
    return out;
  }

  if (opts.skipEmbed) {
    console.log(
      `  Embeddings: reused ${out.size} cached vectors; skipping ${pending.length} uncached docs (--no-embed passed)`,
    );
    return out;
  }

  const runBatches = async (
    label: string,
    embedBatch: (texts: readonly string[]) => Promise<Uint8Array[]>,
  ) => {
    console.log(
      `  Embeddings: ${out.size} cached, generating ${pending.length} vectors via ${EMBEDDING_MODEL} (${label})...`,
    );
    const totalBatches = Math.ceil(pending.length / BATCH_SIZE);
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      const batchNum = Math.floor(i / BATCH_SIZE) + 1;
      console.log(`    Batch ${batchNum}/${totalBatches} (${batch.length} docs)...`);
      const vecs = await embedBatch(batch.map((b) => b.text));
      for (let j = 0; j < batch.length; j++) {
        const item = batch[j];
        const vec = vecs[j];
        out.set(item.id, vec);
        cache[item.id] = { textHash: item.textHash, vectorB64: vectorToBase64(vec) };
      }
      saveCache(cachePath, cache);
      if (i + BATCH_SIZE < pending.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    console.log(`  Embeddings ready: ${out.size}/${docs.length} documents embedded.`);
  };

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (accountId && apiToken) {
    await runBatches("Cloudflare REST API", (texts) =>
      embedBatchViaCloudflare(accountId, apiToken, texts),
    );
    return out;
  }

  try {
    await withWranglerAiProxy(async (ai) => {
      await runBatches("Wrangler remote AI binding", (texts) => embedBatchViaWranglerAi(ai, texts));
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `  Embeddings: reused ${out.size} cached vectors; Wrangler remote AI unavailable (${msg.split("\n")[0]}). ` +
        `Run \`wrangler login\` or set CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN to populate the vector index.`,
    );
  }
  return out;
}
