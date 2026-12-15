// Cloudflare Worker `ObjectStoreAdapter` directly backed by dedicated `R2Bucket` bindings
// (`PUBLIC_DB_BUCKET` for `s3://public`, `PRIVATE_DB_BUCKET` for `s3://private`).
// Zero HTTP hops inside the Worker; supports conditional `If-Match` / `If-None-Match` CAS on `meta/head`.

import { hex16, type HeadFetchResult, type ObjectStoreAdapter } from "../../src/db/mvcc-driver.ts";
import { MVCC_STORAGE_PREFIX, normalizeStoragePrefix, prefixObjectKey } from "./storage-prefix.ts";

export interface WorkerR2Buckets {
  publicBucket: R2Bucket;
  privateBucket: R2Bucket;
}

function normalizeEtag(etag: string): string {
  const t = etag.trim();
  if (!t) return "";
  return t.startsWith('"') && t.endsWith('"') ? t : `"${t}"`;
}

function stripQuotes(etag: string): string {
  const t = etag.trim();
  return t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

export class CloudflareR2Adapter implements ObjectStoreAdapter {
  private readonly buckets: WorkerR2Buckets;
  readonly prefix: string;

  constructor(buckets: WorkerR2Buckets, prefix = MVCC_STORAGE_PREFIX) {
    this.buckets = buckets;
    this.prefix = normalizeStoragePrefix(prefix);
  }

  private bucketFor(uri: string): R2Bucket {
    return uri.includes("private") ? this.buckets.privateBucket : this.buckets.publicBucket;
  }

  private keyFor(relKey: string): string {
    return prefixObjectKey(this.prefix, relKey);
  }

  async getHead(uri: string, relKey: string, inmEtag?: string): Promise<HeadFetchResult> {
    const bucket = this.bucketFor(uri);
    const key = this.keyFor(relKey);
    const obj = await bucket.get(
      key,
      inmEtag ? { onlyIf: { etagDoesNotMatch: stripQuotes(inmEtag) } } : undefined,
    );
    if (!obj) return { status: 404 };
    // When `onlyIf` does not match, R2 returns an `R2Object` without a `body` (`R2ObjectBody` has `.body`).
    if (!("body" in obj) || !obj.body) {
      return { status: 304, etag: normalizeEtag(obj.httpEtag || obj.etag || inmEtag || "") };
    }
    const buf = new Uint8Array(await obj.arrayBuffer());
    return { status: 200, data: buf, etag: normalizeEtag(obj.httpEtag || obj.etag) };
  }

  async getRange(uri: string, segId: bigint, offset: number, length: number): Promise<Uint8Array | null> {
    const bucket = this.bucketFor(uri);
    const key = this.keyFor(`seg/${hex16(segId)}.cow`);
    const obj = await bucket.get(key, { range: { offset, length } });
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async putSeg(uri: string, segId: bigint, data: Uint8Array): Promise<{ ok: boolean; conflict?: boolean }> {
    const bucket = this.bucketFor(uri);
    const key = this.keyFor(`seg/${hex16(segId)}.cow`);
    const res = await bucket.put(key, data, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: {
        contentType: "application/octet-stream",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    if (!res) return { ok: false, conflict: true };
    return { ok: true };
  }

  async casHead(
    uri: string,
    relKey: string,
    expEtag: string,
    data: Uint8Array,
  ): Promise<{ ok: boolean; conflict?: boolean; etag?: string }> {
    const bucket = this.bucketFor(uri);
    const key = this.keyFor(relKey);
    const res = await bucket.put(key, data, {
      onlyIf: expEtag ? { etagMatches: stripQuotes(expEtag) } : { etagDoesNotMatch: "*" },
      httpMetadata: {
        contentType: "application/octet-stream",
        cacheControl: "no-store",
      },
    });
    if (!res) return { ok: false, conflict: true };
    return { ok: true, etag: normalizeEtag(res.httpEtag || res.etag) };
  }

  async deleteSeg(uri: string, segId: bigint): Promise<void> {
    const bucket = this.bucketFor(uri);
    await bucket.delete(this.keyFor(`seg/${hex16(segId)}.cow`));
  }
}
