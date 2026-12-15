// Worker HTTP proxy for browser sqlite-mvcc reads:
//   GET/HEAD /api/db/public/meta/head              (public, no-store, If-None-Match -> 304)
//   GET/HEAD /api/db/public/seg/<16hex>.cow        (public, immutable, Range -> 206)
//   GET/HEAD /api/db/private/meta/head             (admin-only 403, private/no-store, 304)
//   GET/HEAD /api/db/private/seg/<16hex>.cow       (admin-only 403, private/immutable, Range -> 206)
//
// No PUT or DELETE endpoints exist here — all writes go exclusively through `POST /api/mutate`.

import { resolveSessionIdentity } from "../session.ts";
import { loadDbBuckets, localDbRootDir } from "./server-db.ts";
import { MVCC_FORMAT_VERSION, MVCC_STORAGE_PREFIX, prefixObjectKey } from "./storage-prefix.ts";

const SEG_KEY_RE = /^seg\/[0-9a-f]{16}\.cow$/;

function parseClosedRangeHeader(header: string | null): { offset: number; length: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d+)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return "unsatisfiable";
  }
  return { offset: start, length: end - start + 1 };
}

function parseRangeHeader(header: string | null, totalSize: number): { offset: number; length: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const endRaw = match[2] ? Number(match[2]) : totalSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(endRaw) || start >= totalSize || endRaw < start) {
    return "unsatisfiable";
  }
  const end = Math.min(endRaw, totalSize - 1);
  return { offset: start, length: end - start + 1 };
}

function getEdgeCache(): Cache | null {
  if (typeof caches === "undefined") return null;
  const def = (caches as unknown as { default?: Cache }).default;
  return def ?? null;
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

function textError(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleDbProxy(request: Request, splat: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textError(405, "Method Not Allowed");
  }

  const trimmed = splat.replace(/^\/+/, "");
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return textError(404, "Not found");

  const scope = trimmed.slice(0, slash);
  const relKey = trimmed.slice(slash + 1);
  if (scope !== "public" && scope !== "private") {
    return textError(404, "Not found");
  }

  const isHead = relKey === "meta/head";
  const isSeg = SEG_KEY_RE.test(relKey);
  if (!isHead && !isSeg) {
    return textError(404, "Not found");
  }

  if (scope === "private") {
    const identity = await resolveSessionIdentity(request);
    if (identity?.role !== "admin") {
      return textError(403, "Forbidden");
    }
  }

  const cacheControl = isHead
    ? scope === "private"
      ? "private, no-store"
      : "no-store"
    : scope === "private"
      ? "private, max-age=31536000, immutable"
      : "public, max-age=31536000, immutable";

  const buckets = await loadDbBuckets();
  if (buckets) {
    const bucket = scope === "private" ? buckets.privateBucket : buckets.publicBucket;
    return serveFromR2Bucket(request, bucket, scope, relKey, isHead, cacheControl);
  }

  return serveFromLocalFs(request, scope, relKey, isHead, cacheControl);
}

async function serveFromR2Bucket(
  request: Request,
  bucket: R2Bucket,
  scope: "public" | "private",
  key: string,
  isHeadObj: boolean,
  cacheControl: string,
): Promise<Response> {
  const r2Key = prefixObjectKey(MVCC_STORAGE_PREFIX, key);
  // Fast path 1: `GET /api/db/{public,private}/meta/head` in ONE R2 round-trip via conditional get.
  if (isHeadObj && request.method === "GET") {
    const inm = request.headers.get("If-None-Match");
    const cleanInm = inm ? stripQuotes(inm) : "";
    const obj = await bucket.get(
      r2Key,
      cleanInm ? { onlyIf: { etagDoesNotMatch: cleanInm } } : undefined,
    );
    if (!obj) return textError(404, "Not found");
    const etag = normalizeEtag(obj.httpEtag || obj.etag);
    if (!("body" in obj) || !obj.body) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        "Cache-Control": cacheControl,
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // Fast path 2: `GET` on an immutable `.cow` segment with a closed `Range: bytes=start-end` header
  // (what BrowserR2Adapter always sends). Uses Cloudflare Edge Cache for public chunks and performs
  // ONE R2 `bucket.get({ range })` on miss instead of `bucket.head()` + `bucket.get()`.
  if (!isHeadObj && request.method === "GET") {
    const closed = parseClosedRangeHeader(request.headers.get("Range"));
    if (closed === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { "Cache-Control": "no-store" } });
    }
    if (closed) {
      const endReq = closed.offset + closed.length - 1;
      const edgeCache = scope === "public" ? getEdgeCache() : null;
      const cacheReq = edgeCache
        ? new Request(`${new URL(request.url).origin}/api/db/public/${key}?v=${MVCC_FORMAT_VERSION}&r=${closed.offset}-${endReq}`, {
            method: "GET",
          })
        : null;

      if (edgeCache && cacheReq) {
        try {
          const hit = await edgeCache.match(cacheReq);
          if (hit) {
            const totalSize = Number(hit.headers.get("X-Mvcc-Total-Size") || "0");
            const etag = hit.headers.get("X-Mvcc-ETag") || "";
            const bodyLen = Number(hit.headers.get("Content-Length") || "0");
            if (totalSize > 0 && bodyLen > 0) {
              const headers = new Headers({
                "Content-Type": "application/octet-stream",
                "Cache-Control": cacheControl,
                "Accept-Ranges": "bytes",
                "Content-Length": String(bodyLen),
                "Content-Range": `bytes ${closed.offset}-${closed.offset + bodyLen - 1}/${totalSize}`,
                Vary: "Range",
                "X-Content-Type-Options": "nosniff",
                "X-Mvcc-Edge-Cache": "HIT",
              });
              if (etag) headers.set("ETag", etag);
              return new Response(hit.body, { status: 206, headers });
            }
          }
        } catch {
          // Ignore transient edge cache errors and fall through to R2.
        }
      }

      const obj = await bucket.get(r2Key, { range: { offset: closed.offset, length: closed.length } });
      if (!obj) return textError(404, "Not found");
      if (closed.offset >= obj.size) {
        await obj.body.cancel().catch(() => {});
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${obj.size}`, "Cache-Control": "no-store" },
        });
      }

      const actualLength = Math.min(closed.length, obj.size - closed.offset);
      const etag = normalizeEtag(obj.httpEtag || obj.etag);
      const headers = new Headers({
        "Content-Type": "application/octet-stream",
        "Cache-Control": cacheControl,
        "Accept-Ranges": "bytes",
        "Content-Length": String(actualLength),
        "Content-Range": `bytes ${closed.offset}-${closed.offset + actualLength - 1}/${obj.size}`,
        ETag: etag,
        Vary: "Range",
        "X-Content-Type-Options": "nosniff",
      });

      if (edgeCache && cacheReq && actualLength > 0) {
        const bytes = await obj.arrayBuffer();
        headers.set("Content-Length", String(bytes.byteLength));
        headers.set("Content-Range", `bytes ${closed.offset}-${closed.offset + bytes.byteLength - 1}/${obj.size}`);
        headers.set("X-Mvcc-Edge-Cache", "MISS");
        try {
          await edgeCache.put(
            cacheReq,
            new Response(bytes.slice(0), {
              status: 200,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(bytes.byteLength),
                "Cache-Control": "public, max-age=31536000, immutable",
                "X-Mvcc-Total-Size": String(obj.size),
                "X-Mvcc-ETag": etag,
              },
            }),
          );
        } catch {
          // Non-fatal: still return the chunk to the caller.
        }
        return new Response(bytes, { status: 206, headers });
      }

      return new Response(obj.body, { status: 206, headers });
    }
  }

  // Fallback for HEAD, full-file GET, or open-ended `bytes=N-` ranges.
  const headObj = await bucket.head(r2Key);
  if (!headObj) return textError(404, "Not found");

  const etag = normalizeEtag(headObj.httpEtag || headObj.etag);
  const inm = request.headers.get("If-None-Match");
  if (isHeadObj && inm && stripQuotes(inm) === stripQuotes(etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const range = !isHeadObj && request.method === "GET"
    ? parseRangeHeader(request.headers.get("Range"), headObj.size)
    : null;
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${headObj.size}`, "Cache-Control": "no-store" },
    });
  }

  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Cache-Control": cacheControl,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  });

  if (request.method === "HEAD") {
    headers.set("Content-Length", String(headObj.size));
    return new Response(null, { status: 200, headers });
  }

  const obj = await bucket.get(r2Key, range ? { range } : undefined);
  if (!obj) return textError(404, "Not found");

  if (range) {
    headers.set("Content-Length", String(range.length));
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${headObj.size}`);
    headers.set("Vary", "Range");
    return new Response(obj.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

async function serveFromLocalFs(
  request: Request,
  scope: "public" | "private",
  relKey: string,
  isHeadObj: boolean,
  cacheControl: string,
): Promise<Response> {
  const fsSpec = "node:fs/promises";
  const pathSpec = "node:path";
  const cryptoSpec = "node:crypto";
  const [fs, path, crypto] = (await Promise.all([
    import(/* @vite-ignore */ fsSpec),
    import(/* @vite-ignore */ pathSpec),
    import(/* @vite-ignore */ cryptoSpec),
  ])) as [typeof import("node:fs/promises"), typeof import("node:path"), typeof import("node:crypto")];

  const filePath = path.join(localDbRootDir(), scope, prefixObjectKey(MVCC_STORAGE_PREFIX, relKey));
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return textError(404, "Not found");
    throw err;
  }

  if (isHeadObj) {
    const data = await fs.readFile(filePath);
    const etag = `"${crypto.createHash("sha256").update(data).digest("hex").slice(0, 32)}"`;
    const inm = request.headers.get("If-None-Match");
    if (inm && stripQuotes(inm) === stripQuotes(etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const headers = new Headers({
      "Content-Type": "application/octet-stream",
      "Content-Length": String(data.byteLength),
      "Cache-Control": cacheControl,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    });
    return new Response(request.method === "HEAD" ? null : data, { status: 200, headers });
  }

  const etag = `"local-${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
  const range = request.method === "GET"
    ? parseRangeHeader(request.headers.get("Range"), stat.size)
    : null;
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${stat.size}`, "Cache-Control": "no-store" },
    });
  }

  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Cache-Control": cacheControl,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  });

  if (request.method === "HEAD") {
    headers.set("Content-Length", String(stat.size));
    return new Response(null, { status: 200, headers });
  }

  if (range) {
    const fh = await fs.open(filePath, "r");
    try {
      const buf = new Uint8Array(range.length);
      const { bytesRead } = await fh.read(buf, 0, range.length, range.offset);
      const body = bytesRead === range.length ? buf : buf.subarray(0, bytesRead);
      headers.set("Content-Length", String(body.byteLength));
      headers.set("Content-Range", `bytes ${range.offset}-${range.offset + body.byteLength - 1}/${stat.size}`);
      return new Response(body, { status: 206, headers });
    } finally {
      await fh.close();
    }
  }

  const data = await fs.readFile(filePath);
  headers.set("Content-Length", String(data.byteLength));
  return new Response(data, { status: 200, headers });
}
