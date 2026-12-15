// Browser Web Worker adapter for sqlite-mvcc over `/api/db/{public,private}/*`.
// - Immutable 64 KiB `seg/*.cow` chunks are persisted in the browser Cache API across reloads.
// - `meta/head` (4 KiB + ETag) is also persisted in Cache API so reloads send `If-None-Match`
//   and receive a 0-byte HTTP 304 when nothing has changed since the previous visit.

import { hex16, type HeadFetchResult, type ObjectStoreAdapter } from "./mvcc-driver.ts";

const PUBLIC_CACHE_NAME = "tantaman-mvcc-pub-seg-v2";
const PRIVATE_CACHE_NAME = "tantaman-mvcc-priv-seg-v2";
const LEGACY_CACHE_NAMES = ["tantaman-mvcc-pub-seg-v1", "tantaman-mvcc-priv-seg-v1"] as const;
let legacyCachesCleaned = false;

function cleanupLegacyCaches(): void {
  if (legacyCachesCleaned || typeof caches === "undefined") return;
  legacyCachesCleaned = true;
  for (const name of LEGACY_CACHE_NAMES) {
    void caches.delete(name).catch(() => false);
  }
}

function parseDbScope(uri: string): "public" | "private" {
  return uri.includes("private") ? "private" : "public";
}

function chunkCacheKey(scope: "public" | "private", segHex: string, offset: number, length: number): string {
  return `https://mvcc-chunk.local/${scope}/seg/${segHex}/${offset}-${length}`;
}

function headCacheKey(scope: "public" | "private", relKey: string): string {
  return `https://mvcc-chunk.local/${scope}/${relKey.replace(/^\/+/, "")}`;
}

export class BrowserR2Adapter implements ObjectStoreAdapter {
  private readonly baseUrl: string;
  private pubCachePromise: Promise<Cache | null> | null = null;
  private privCachePromise: Promise<Cache | null> | null = null;
  private readonly inflightRanges = new Map<string, Promise<Uint8Array | null>>();

  constructor(baseUrl = "") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private getCache(scope: "public" | "private"): Promise<Cache | null> {
    if (typeof caches === "undefined") return Promise.resolve(null);
    cleanupLegacyCaches();
    if (scope === "public") {
      if (!this.pubCachePromise) {
        this.pubCachePromise = caches.open(PUBLIC_CACHE_NAME).catch(() => null);
      }
      return this.pubCachePromise;
    }
    if (!this.privCachePromise) {
      this.privCachePromise = caches.open(PRIVATE_CACHE_NAME).catch(() => null);
    }
    return this.privCachePromise;
  }

  async clearPrivateCache(): Promise<void> {
    this.privCachePromise = null;
    if (typeof caches !== "undefined") {
      await caches.delete(PRIVATE_CACHE_NAME).catch(() => false);
    }
  }

  /** Persist a 4 KiB `meta/head` + ETag in Cache API so reloads can revalidate with a 0-byte 304. */
  async saveCachedHead(uri: string, data: Uint8Array, etag: string, relKey = "meta/head"): Promise<void> {
    if (!etag || data.byteLength === 0) return;
    const scope = parseDbScope(uri);
    const cache = await this.getCache(scope);
    if (!cache) return;
    const key = headCacheKey(scope, relKey);
    await cache
      .put(
        key,
        new Response(data.slice(), {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Mvcc-ETag": etag,
          },
        }),
      )
      .catch(() => {});
  }

  private async readCachedHead(
    scope: "public" | "private",
    relKey: string,
  ): Promise<{ data: Uint8Array; etag: string } | null> {
    const cache = await this.getCache(scope);
    if (!cache) return null;
    try {
      const hit = await cache.match(headCacheKey(scope, relKey));
      if (!hit) return null;
      const etag = hit.headers.get("X-Mvcc-ETag") || "";
      if (!etag) return null;
      const data = new Uint8Array(await hit.arrayBuffer());
      if (data.byteLength === 0) return null;
      return { data, etag };
    } catch {
      return null;
    }
  }

  async getHead(uri: string, relKey: string, inmEtag?: string): Promise<HeadFetchResult> {
    const scope = parseDbScope(uri);
    const cleanRel = relKey.replace(/^\/+/, "");
    const url = `${this.baseUrl}/api/db/${scope}/${cleanRel}`;

    // On initial cold open (`!inmEtag`), send the persisted ETag from Cache API so unchanged
    // reloads receive a 0-byte 304 and hydrate directly from cached head bytes.
    const cached = !inmEtag ? await this.readCachedHead(scope, cleanRel) : null;
    const effectiveInm = inmEtag || cached?.etag || "";

    const headers: Record<string, string> = {};
    if (effectiveInm) headers["If-None-Match"] = effectiveInm;

    const res = await fetch(url, {
      method: "GET",
      headers,
      credentials: "same-origin",
      cache: "no-store",
    });

    if (res.status === 304) {
      const etag = res.headers.get("ETag") || effectiveInm;
      if (!inmEtag && cached) {
        return { status: 200, data: cached.data, etag };
      }
      return { status: 304, etag };
    }
    if (res.status === 404) return { status: 404 };
    if (!res.ok) {
      throw new Error(`GET ${url} failed with HTTP ${res.status}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const etag = res.headers.get("ETag") || "";
    if (etag && buf.byteLength > 0) {
      void this.saveCachedHead(uri, buf, etag, cleanRel);
    }
    return { status: 200, data: buf, etag };
  }

  async getRange(uri: string, segId: bigint, offset: number, length: number): Promise<Uint8Array | null> {
    const scope = parseDbScope(uri);
    const segHex = hex16(segId);
    const cKey = chunkCacheKey(scope, segHex, offset, length);

    const existing = this.inflightRanges.get(cKey);
    if (existing) return existing;

    const task = (async (): Promise<Uint8Array | null> => {
      const cache = await this.getCache(scope);
      if (cache) {
        try {
          const hit = await cache.match(cKey);
          if (hit) return new Uint8Array(await hit.arrayBuffer());
        } catch {
          // Ignore transient Cache API errors and fall through to network.
        }
      }

      const url = `${this.baseUrl}/api/db/${scope}/seg/${segHex}.cow`;
      const end = offset + length - 1;
      // `cache: "no-store"` bypasses Chromium's HTTP disk-cache per-URL lock (`HTTP_CACHE_LOCK`),
      // which otherwise serializes concurrent Range requests to the same `.cow` segment URL into
      // 1.3-1.8s sequential stalls. Persistent caching lives in Cache API above.
      const res = await fetch(url, {
        method: "GET",
        headers: { Range: `bytes=${offset}-${end}` },
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.status === 404 || res.status === 416) return null;
      if (!res.ok) {
        throw new Error(`GET ${url} (${offset}-${end}) failed with HTTP ${res.status}`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());

      // Store as a synthetic 200 OK response in Cache API (immutable segment bytes never change).
      if (cache && buf.byteLength > 0) {
        void cache
          .put(
            cKey,
            new Response(buf, {
              status: 200,
              headers: {
                "Content-Type": "application/octet-stream",
                "Cache-Control": "public, max-age=31536000, immutable",
              },
            }),
          )
          .catch(() => {});
      }
      return buf;
    })();

    this.inflightRanges.set(cKey, task);
    try {
      return await task;
    } finally {
      this.inflightRanges.delete(cKey);
    }
  }
}
