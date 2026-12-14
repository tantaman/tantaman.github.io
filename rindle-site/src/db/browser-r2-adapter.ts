// Browser Web Worker adapter for sqlite-mvcc over `/api/db/{public,private}/*`.
// Immutable 64 KiB `seg/*.cow` chunks are persisted in the browser Cache API across page reloads,
// while `meta/head` uses conditional `If-None-Match` (HTTP 304) against the Worker proxy.

import { hex16, type HeadFetchResult, type ObjectStoreAdapter } from "./mvcc-driver.ts";

const PUBLIC_CACHE_NAME = "tantaman-mvcc-pub-seg-v1";
const PRIVATE_CACHE_NAME = "tantaman-mvcc-priv-seg-v1";

function parseDbScope(uri: string): "public" | "private" {
  return uri.includes("private") ? "private" : "public";
}

function chunkCacheKey(scope: "public" | "private", segHex: string, offset: number, length: number): string {
  return `https://mvcc-chunk.local/${scope}/seg/${segHex}/${offset}-${length}`;
}

export class BrowserR2Adapter implements ObjectStoreAdapter {
  private readonly baseUrl: string;
  private pubCachePromise: Promise<Cache | null> | null = null;
  private privCachePromise: Promise<Cache | null> | null = null;

  constructor(baseUrl = "") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private getCache(scope: "public" | "private"): Promise<Cache | null> {
    if (typeof caches === "undefined") return Promise.resolve(null);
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

  async getHead(uri: string, relKey: string, inmEtag?: string): Promise<HeadFetchResult> {
    const scope = parseDbScope(uri);
    const cleanRel = relKey.replace(/^\/+/, "");
    const url = `${this.baseUrl}/api/db/${scope}/${cleanRel}`;
    const headers: Record<string, string> = {};
    if (inmEtag) headers["If-None-Match"] = inmEtag;
    const res = await fetch(url, {
      method: "GET",
      headers,
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 304) {
      return { status: 304, etag: res.headers.get("ETag") || inmEtag || "" };
    }
    if (res.status === 404) return { status: 404 };
    if (!res.ok) {
      throw new Error(`GET ${url} failed with HTTP ${res.status}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const etag = res.headers.get("ETag") || "";
    return { status: 200, data: buf, etag };
  }

  async getRange(uri: string, segId: bigint, offset: number, length: number): Promise<Uint8Array | null> {
    const scope = parseDbScope(uri);
    const segHex = hex16(segId);
    const cache = await this.getCache(scope);
    const cKey = chunkCacheKey(scope, segHex, offset, length);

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
    const res = await fetch(url, {
      method: "GET",
      headers: { Range: `bytes=${offset}-${end}` },
      credentials: "same-origin",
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
  }
}
