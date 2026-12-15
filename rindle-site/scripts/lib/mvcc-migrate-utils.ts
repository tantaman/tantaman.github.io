// Shared filesystem, R2 upload, and format-header inspection helpers for MVCC migration scripts.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { MVCC_STORAGE_PREFIX, normalizeStoragePrefix } from "../../server/db/storage-prefix.ts";

export function dirSizeBytes(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return { files, bytes };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = dirSizeBytes(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files++;
      bytes += fs.statSync(full).size;
    }
  }
  return { files, bytes };
}

export function listFilesRecursive(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function readMvccHeadFormat(headPath: string): { magic: string; version: number; txid: bigint } | null {
  if (!fs.existsSync(headPath)) return null;
  const buf = fs.readFileSync(headPath);
  if (buf.length < 16) return null;
  return {
    magic: buf.subarray(0, 4).toString("ascii"),
    version: buf.readUInt32BE(4),
    txid: buf.readBigUInt64BE(8),
  };
}

/**
 * Atomically replace only the prefixed subdirectory (`<outDir>/<scope>/<prefix>`) from a staging dir,
 * leaving any legacy unprefixed v5 objects in `<outDir>/<scope>/` intact.
 */
export function swapPrefixedStore(
  stagingDir: string,
  outDir: string,
  prefix = MVCC_STORAGE_PREFIX,
): void {
  const cleanPrefix = normalizeStoragePrefix(prefix).replace(/\/$/, "");
  for (const scope of ["public", "private"] as const) {
    const srcSub = cleanPrefix
      ? path.join(stagingDir, scope, cleanPrefix)
      : path.join(stagingDir, scope);
    const dstSub = cleanPrefix
      ? path.join(outDir, scope, cleanPrefix)
      : path.join(outDir, scope);
    fs.mkdirSync(path.dirname(dstSub), { recursive: true });
    fs.rmSync(dstSub, { recursive: true, force: true });
    fs.renameSync(srcSub, dstSub);
  }
  fs.rmSync(stagingDir, { recursive: true, force: true });
}

/**
 * Upload all objects under `<outDir>/<scope>/<prefix>` to R2, placing immutable segments BEFORE
 * `meta/head` so live readers never observe a dangling head pointer.
 */
export function uploadPrefixedToR2(
  outDir: string,
  publicBucketName: string,
  privateBucketName: string,
  prefix = MVCC_STORAGE_PREFIX,
): void {
  const cleanPrefix = normalizeStoragePrefix(prefix).replace(/\/$/, "");
  for (const [scope, bucket] of [
    ["public", publicBucketName],
    ["private", privateBucketName],
  ] as const) {
    const baseDir = cleanPrefix ? path.join(outDir, scope, cleanPrefix) : path.join(outDir, scope);
    const relFiles = listFilesRecursive(baseDir, cleanPrefix).sort((a, b) => {
      const aHead = a.endsWith("meta/head");
      const bHead = b.endsWith("meta/head");
      if (aHead && !bHead) return 1;
      if (bHead && !aHead) return -1;
      return a.localeCompare(b);
    });
    console.log(`\nUploading ${relFiles.length} objects to R2 bucket "${bucket}" (prefix "${prefix}")...`);
    for (const rel of relFiles) {
      const full = path.join(outDir, scope, rel);
      const isHead = rel.endsWith("meta/head");
      const cacheControl = isHead ? "no-store" : "public, max-age=31536000, immutable";
      execFileSync(
        "pnpm",
        [
          "exec",
          "wrangler",
          "r2",
          "object",
          "put",
          `${bucket}/${rel}`,
          "--file",
          full,
          "--content-type",
          "application/octet-stream",
          "--cache-control",
          cacheControl,
          "--remote",
        ],
        { stdio: "inherit" },
      );
    }
  }
  console.log("\nR2 upload complete!");
}
