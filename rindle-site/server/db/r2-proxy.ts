// Worker HTTP proxy for browser sqlite-mvcc reads:
//   GET/HEAD /api/db/public/meta/head              (public, no-store, If-None-Match -> 304)
//   GET/HEAD /api/db/public/seg/<16hex>.cow        (public, immutable, Range -> 206)
//   GET/HEAD /api/db/private/meta/head             (admin-only 403, private/no-store, 304)
//   GET/HEAD /api/db/private/seg/<16hex>.cow       (admin-only 403, private/immutable, Range -> 206)
//
// No PUT or DELETE endpoints exist here — all writes go exclusively through `POST /api/mutate`.

import { resolveSessionIdentity } from "../session.ts";
import { loadDbBuckets, localDbRootDir } from "./server-db.ts";

const SEG_KEY_RE = /^seg\/[0-9a-f]{16}\.cow$/;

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
    return serveFromR2Bucket(request, bucket, relKey, isHead, cacheControl);
  }

  return serveFromLocalFs(request, scope, relKey, isHead, cacheControl);
}

async function serveFromR2Bucket(
  request: Request,
  bucket: R2Bucket,
  key: string,
  isHeadObj: boolean,
  cacheControl: string,
): Promise<Response> {
  const headObj = await bucket.head(key);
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

  const obj = await bucket.get(key, range ? { range } : undefined);
  if (!obj) return textError(404, "Not found");

  if (range) {
    headers.set("Content-Length", String(range.length));
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${headObj.size}`);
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

  const filePath = path.join(localDbRootDir(), scope, relKey);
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
