// Browser Web Worker local VFS for `local_explore` (`ATTACH '/explore-<user>.db' AS local_explore`).
// Primary: OPFS `FileSystemSyncAccessHandle` (true synchronous byte-range I/O in Dedicated Workers).
// Fallback: In-memory `Uint8Array` VFS persisted to IndexedDB on `sync()` when OPFS sync handles
// are unavailable (e.g. private browsing or older browser builds).

import type { LocalVfs } from "./mvcc-driver.ts";

const OPFS_DIR = "tantaman-mvcc-local";
const IDB_NAME = "tantaman-mvcc-local-vfs";
const IDB_STORE = "files";

function normalizeFileName(path: string): string {
  const clean = String(path || "")
    .replace(/^\/+/, "")
    .replace(/\.\./g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  return clean || "local.db";
}

interface SyncHandle {
  getSize(): number;
  read(buf: ArrayBufferView, opts?: { at?: number }): number;
  write(buf: ArrayBufferView, opts?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

/**
 * OPFS VFS backed by pre-opened `FileSystemSyncAccessHandle`s. Because `createSyncAccessHandle()`
 * is async while `host_io_open` is synchronous, we pre-open the database file (and its `.shm`
 * companion if ever accessed) during Worker boot.
 */
class OpfsSyncVfs implements LocalVfs {
  private readonly handles = new Map<string, SyncHandle>();
  private readonly fds = new Map<number, string>();
  private nextFd = 1;

  constructor(initialHandles: Map<string, SyncHandle>) {
    for (const [k, v] of initialHandles.entries()) this.handles.set(k, v);
  }

  exists(path: string): number {
    const h = this.handles.get(normalizeFileName(path));
    if (!h) return 0;
    return h.getSize() > 0 ? 1 : 0;
  }

  open(path: string): number {
    const name = normalizeFileName(path);
    if (!this.handles.has(name)) return -1;
    const fd = this.nextFd++;
    this.fds.set(fd, name);
    return fd;
  }

  close(fd: number): number {
    this.fds.delete(fd);
    return 0;
  }

  size(fd: number): bigint {
    const name = this.fds.get(fd);
    const h = name ? this.handles.get(name) : undefined;
    if (!h) return -1n;
    return BigInt(h.getSize());
  }

  pread(fd: number, dst: Uint8Array, offset: bigint): bigint {
    const name = this.fds.get(fd);
    const h = name ? this.handles.get(name) : undefined;
    if (!h) return -1n;
    // Copy via a standalone buffer to avoid SharedArrayBuffer / detached view edge cases
    const tmp = new Uint8Array(dst.length);
    const n = h.read(tmp, { at: Number(offset) });
    if (n > 0) dst.set(tmp.subarray(0, n), 0);
    return BigInt(n);
  }

  pwrite(fd: number, src: Uint8Array, offset: bigint): bigint {
    const name = this.fds.get(fd);
    const h = name ? this.handles.get(name) : undefined;
    if (!h) return -1n;
    const copy = new Uint8Array(src.length);
    copy.set(src);
    const n = h.write(copy, { at: Number(offset) });
    return BigInt(n);
  }

  truncate(fd: number, newSize: bigint): number {
    const name = this.fds.get(fd);
    const h = name ? this.handles.get(name) : undefined;
    if (!h) return -1;
    h.truncate(Number(newSize));
    return 0;
  }

  sync(fd: number): number {
    const name = this.fds.get(fd);
    const h = name ? this.handles.get(name) : undefined;
    if (!h) return -1;
    h.flush();
    return 0;
  }

  dispose(): void {
    for (const h of this.handles.values()) {
      try { h.flush(); } catch {}
      try { h.close(); } catch {}
    }
    this.handles.clear();
    this.fds.clear();
  }
}

class MemoryIdbVfs implements LocalVfs {
  private readonly files = new Map<string, Uint8Array>();
  private readonly fds = new Map<number, string>();
  private nextFd = 1;
  private idb: IDBDatabase | null = null;

  constructor(initial: Map<string, Uint8Array>, idb: IDBDatabase | null) {
    for (const [k, v] of initial.entries()) this.files.set(k, v);
    this.idb = idb;
  }

  exists(path: string): number {
    const f = this.files.get(normalizeFileName(path));
    return f && f.length > 0 ? 1 : 0;
  }

  open(path: string): number {
    const name = normalizeFileName(path);
    if (!this.files.has(name)) this.files.set(name, new Uint8Array(0));
    const fd = this.nextFd++;
    this.fds.set(fd, name);
    return fd;
  }

  close(fd: number): number {
    this.fds.delete(fd);
    return 0;
  }

  size(fd: number): bigint {
    const name = this.fds.get(fd);
    const f = name ? this.files.get(name) : undefined;
    return f ? BigInt(f.length) : -1n;
  }

  pread(fd: number, dst: Uint8Array, offset: bigint): bigint {
    const name = this.fds.get(fd);
    const f = name ? this.files.get(name) : undefined;
    if (!f) return -1n;
    const off = Number(offset);
    if (off >= f.length) return 0n;
    const n = Math.min(dst.length, f.length - off);
    dst.set(f.subarray(off, off + n), 0);
    return BigInt(n);
  }

  pwrite(fd: number, src: Uint8Array, offset: bigint): bigint {
    const name = this.fds.get(fd);
    if (!name) return -1n;
    let f = this.files.get(name) ?? new Uint8Array(0);
    const off = Number(offset);
    const end = off + src.length;
    if (end > f.length) {
      const grown = new Uint8Array(end);
      grown.set(f, 0);
      f = grown;
      this.files.set(name, f);
    }
    f.set(src, off);
    return BigInt(src.length);
  }

  truncate(fd: number, newSize: bigint): number {
    const name = this.fds.get(fd);
    if (!name) return -1;
    const f = this.files.get(name) ?? new Uint8Array(0);
    const sz = Number(newSize);
    const next = new Uint8Array(sz);
    next.set(f.subarray(0, Math.min(f.length, sz)), 0);
    this.files.set(name, next);
    return 0;
  }

  sync(fd: number): number {
    const name = this.fds.get(fd);
    const f = name ? this.files.get(name) : undefined;
    if (name && f && this.idb) {
      try {
        const tx = this.idb.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(f.slice(), name);
      } catch {
        // Best-effort persistence on fallback path.
      }
    }
    return 0;
  }

  dispose(): void {
    this.idb?.close();
    this.idb = null;
  }
}

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function loadIdbFiles(db: IDBDatabase, names: string[]): Promise<Map<string, Uint8Array>> {
  return new Promise((resolve) => {
    const out = new Map<string, Uint8Array>();
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      for (const name of names) {
        const req = store.get(name);
        req.onsuccess = () => {
          if (req.result instanceof Uint8Array) out.set(name, req.result);
          else if (req.result instanceof ArrayBuffer) out.set(name, new Uint8Array(req.result));
        };
      }
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => resolve(out);
    } catch {
      resolve(out);
    }
  });
}

/**
 * Initialize a persistent local VFS for `filePath` (e.g. `"/explore-anonymous.db"`).
 * Uses OPFS `FileSystemSyncAccessHandle` when available, otherwise falls back to IDB-backed RAM VFS.
 */
export async function createBrowserLocalVfs(filePath: string): Promise<LocalVfs> {
  const baseName = normalizeFileName(filePath);
  const candidates = [baseName, `${baseName}.shm`, `${baseName}-wal`];

  try {
    const storage = (self as unknown as { navigator?: { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } } })
      .navigator?.storage;
    if (storage?.getDirectory) {
      const root = await storage.getDirectory();
      const dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
      const handles = new Map<string, SyncHandle>();
      for (const name of candidates) {
        const fh = await dir.getFileHandle(name, { create: true }) as FileSystemFileHandle & {
          createSyncAccessHandle?: () => Promise<SyncHandle>;
        };
        if (typeof fh.createSyncAccessHandle !== "function") {
          for (const h of handles.values()) h.close();
          throw new Error("createSyncAccessHandle unavailable");
        }
        handles.set(name, await fh.createSyncAccessHandle());
      }
      return new OpfsSyncVfs(handles);
    }
  } catch {
    // Fall through to IndexedDB-backed in-memory VFS.
  }

  const idb = await openIdb();
  const initial = idb ? await loadIdbFiles(idb, candidates) : new Map<string, Uint8Array>();
  return new MemoryIdbVfs(initial, idb);
}
