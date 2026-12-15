// Node.js local filesystem `ObjectStoreAdapter` storing R2 objects under `.mvcc-r2/{public,private}/`.
// Gives `pnpm dev`, tests, and migration scripts the exact same object-store CAS & Range-GET
// semantics as Cloudflare R2 with zero external daemon.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { hex16, type HeadFetchResult, type ObjectStoreAdapter } from "../../src/db/mvcc-driver.ts";
import { MVCC_STORAGE_PREFIX, normalizeStoragePrefix, prefixObjectKey } from "./storage-prefix.ts";

function scopeDir(rootDir: string, uri: string): string {
  const scope = uri.includes("private") ? "private" : "public";
  return path.join(rootDir, scope);
}

function computeEtag(data: Uint8Array): string {
  return `"${createHash("sha256").update(data).digest("hex").slice(0, 32)}"`;
}

function normEtag(etag: string): string {
  const t = etag.trim();
  if (!t) return "";
  return t.startsWith('"') && t.endsWith('"') ? t : `"${t}"`;
}

export class FsR2Adapter implements ObjectStoreAdapter {
  readonly rootDir: string;
  readonly prefix: string;

  constructor(rootDir = path.join(process.cwd(), ".mvcc-r2"), prefix = MVCC_STORAGE_PREFIX) {
    this.rootDir = rootDir;
    this.prefix = normalizeStoragePrefix(prefix);
  }

  private resolveKey(uri: string, relKey: string): string {
    const clean = relKey.replace(/^\/+/, "");
    if (clean.includes("..")) throw new Error(`Invalid object key: ${relKey}`);
    return path.join(scopeDir(this.rootDir, uri), prefixObjectKey(this.prefix, clean));
  }

  async getHead(uri: string, relKey: string, inmEtag?: string): Promise<HeadFetchResult> {
    const file = this.resolveKey(uri, relKey);
    try {
      const data = new Uint8Array(await fs.readFile(file));
      const etag = computeEtag(data);
      if (inmEtag && normEtag(inmEtag) === etag) {
        return { status: 304, etag };
      }
      return { status: 200, data, etag };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: 404 };
      throw err;
    }
  }

  async getRange(uri: string, segId: bigint, offset: number, length: number): Promise<Uint8Array | null> {
    const file = this.resolveKey(uri, `seg/${hex16(segId)}.cow`);
    let fh: fs.FileHandle | null = null;
    try {
      fh = await fs.open(file, "r");
      const stat = await fh.stat();
      if (offset >= stat.size) return null;
      const toRead = Math.min(length, stat.size - offset);
      const buf = new Uint8Array(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      return bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    } finally {
      await fh?.close();
    }
  }

  async putSeg(uri: string, segId: bigint, data: Uint8Array): Promise<{ ok: boolean; conflict?: boolean }> {
    const file = this.resolveKey(uri, `seg/${hex16(segId)}.cow`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    try {
      await fs.writeFile(file, data, { flag: "wx" });
      return { ok: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return { ok: false, conflict: true };
      throw err;
    }
  }

  async casHead(
    uri: string,
    relKey: string,
    expEtag: string,
    data: Uint8Array,
  ): Promise<{ ok: boolean; conflict?: boolean; etag?: string }> {
    const file = this.resolveKey(uri, relKey);
    await fs.mkdir(path.dirname(file), { recursive: true });

    let existingEtag: string | null = null;
    try {
      const existing = new Uint8Array(await fs.readFile(file));
      existingEtag = computeEtag(existing);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    if (!expEtag) {
      if (existingEtag !== null) return { ok: false, conflict: true };
    } else if (existingEtag === null || existingEtag !== normEtag(expEtag)) {
      return { ok: false, conflict: true };
    }

    const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
    return { ok: true, etag: computeEtag(data) };
  }

  async deleteSeg(uri: string, segId: bigint): Promise<void> {
    const file = this.resolveKey(uri, `seg/${hex16(segId)}.cow`);
    await fs.unlink(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }
}
