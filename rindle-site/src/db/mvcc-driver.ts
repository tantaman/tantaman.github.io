// Runtime-agnostic async TypeScript driver for `sqlite_mvcc_lib.wasm`.
// Works identically in Browser Web Workers, Cloudflare Workers (`workerd`), and Node.js.
//
// Reads use pure-async `DB_OBJ_MISS (-5)` faulting rounds over 64 KiB aligned object-store chunks
// (`Promise.all` with bounded concurrency). Writes use staged async flush (`BEGIN ... COMMIT`
// buffers `putSeg` + `casHead` inside WASM, flushes asynchronously to R2 after `COMMIT`, then
// pushes the real R2 ETag back via `sqlite3_mvcc_set_head_etag`).

const td = new TextDecoder("utf-8");
const te = new TextEncoder();

export const SQLITE_OK = 0;
export const SQLITE_ROW = 100;
export const SQLITE_DONE = 101;
const SQLITE_OPEN_READWRITE = 0x00000002;
const SQLITE_OPEN_CREATE = 0x00000004;
const SQLITE_INTEGER = 1;
const SQLITE_FLOAT = 2;
const SQLITE_TEXT = 3;
const SQLITE_BLOB = 4;
const SQLITE_NULL = 5;

const DB_OBJ_MISS = -5;
const WASM_MISS_KIND_HEAD = 0;
const WASM_MISS_KIND_PAGE = 1;

export const PAGE_SIZE = 4096;
export const CHUNK_PAGES = 32; // 128 KiB aligned Range GETs (halves cold FTS/IVF RTTs over R2)
export const CHUNK_BYTES = CHUNK_PAGES * PAGE_SIZE;

export type SqlValue = string | number | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export type HeadFetchResult =
  | { status: 200; data: Uint8Array; etag: string }
  | { status: 304; etag: string }
  | { status: 404 };

export interface ObjectStoreAdapter {
  getHead(uri: string, relKey: string, inmEtag?: string): Promise<HeadFetchResult>;
  getRange(uri: string, segId: bigint, offset: number, length: number): Promise<Uint8Array | null>;
  putSeg?(uri: string, segId: bigint, data: Uint8Array): Promise<{ ok: boolean; conflict?: boolean }>;
  casHead?(
    uri: string,
    relKey: string,
    expEtag: string,
    data: Uint8Array,
  ): Promise<{ ok: boolean; conflict?: boolean; etag?: string }>;
  deleteSeg?(uri: string, segId: bigint): Promise<void>;
}

export interface LocalVfs {
  exists(path: string): number;
  open(path: string, readOnly: boolean): number;
  close(fd: number): number;
  size(fd: number): bigint;
  pread(fd: number, dst: Uint8Array, offset: bigint): bigint;
  pwrite(fd: number, src: Uint8Array, offset: bigint): bigint;
  truncate(fd: number, newSize: bigint): number;
  sync(fd: number): number;
  dispose?(): void;
}

export interface PublishedHead {
  uri: string;
  schema: string;
  data: Uint8Array;
  etag: string;
  txid: bigint;
}

export class CasConflictError extends Error {
  readonly code = "CAS_CONFLICT";
  constructor(message = "Optimistic CAS conflict on meta/head") {
    super(message);
    this.name = "CasConflictError";
  }
}

export class SegmentNotFoundError extends Error {
  readonly code = "SEG_NOT_FOUND";
  constructor(uri: string, segId: bigint) {
    super(`Segment ${hex16(segId)} not found in ${uri}`);
    this.name = "SegmentNotFoundError";
  }
}

export function hex16(v: bigint): string {
  return BigInt.asUintN(64, v).toString(16).padStart(16, "0");
}

export function baseObjUri(uri: string): string {
  const q = uri.indexOf("?");
  return (q >= 0 ? uri.slice(0, q) : uri).replace(/\/+$/, "");
}

export interface MvccDatabaseOptions {
  wasmModule: WebAssembly.Module;
  adapter: ObjectStoreAdapter;
  vfs?: LocalVfs;
  allowRemoteWrites?: boolean;
  /** Max cached 64 KiB chunks in RAM (default 256 = 16 MiB). */
  maxCachedChunks?: number;
  /** Max concurrent async fetches per DB_OBJ_MISS round (default 6). */
  maxConcurrency?: number;
}

interface MvccWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  wasm_alloc(size: number): number;
  wasm_free(ptr: number): void;
  wasm_obj_miss_count(): number;
  wasm_obj_miss_handle(idx: number): number;
  wasm_obj_miss_kind(idx: number): number;
  wasm_obj_miss_seg(idx: number): bigint;
  wasm_obj_miss_page(idx: number): bigint;
  wasm_obj_clear_misses(): void;
  sqlite3_open_v2(filenamePtr: number, ppDb: number, flags: number, zVfs: number): number;
  sqlite3_close_v2(db: number): number;
  sqlite3_errmsg(db: number): number;
  sqlite3_prepare_v2(db: number, sqlPtr: number, nByte: number, ppStmt: number, pzTail: number): number;
  sqlite3_bind_null(stmt: number, idx: number): number;
  sqlite3_bind_int(stmt: number, idx: number, v: number): number;
  sqlite3_bind_int64(stmt: number, idx: number, v: bigint): number;
  sqlite3_bind_double(stmt: number, idx: number, v: number): number;
  sqlite3_bind_text(stmt: number, idx: number, ptr: number, n: number, dtor: number): number;
  sqlite3_bind_blob(stmt: number, idx: number, ptr: number, n: number, dtor: number): number;
  sqlite3_step(stmt: number): number;
  sqlite3_finalize(stmt: number): number;
  sqlite3_column_count(stmt: number): number;
  sqlite3_column_name(stmt: number, col: number): number;
  sqlite3_column_type(stmt: number, col: number): number;
  sqlite3_column_int64(stmt: number, col: number): bigint;
  sqlite3_column_double(stmt: number, col: number): number;
  sqlite3_column_text(stmt: number, col: number): number;
  sqlite3_column_blob(stmt: number, col: number): number;
  sqlite3_column_bytes(stmt: number, col: number): number;
  sqlite3_changes(db: number): number;
  sqlite3_get_autocommit(db: number): number;
  sqlite3_db_release_memory(db: number): number;
  sqlite3_mvcc_sync_remote(db: number, schemaPtr: number, outUpdatedPtr: number): number;
  sqlite3_mvcc_head_etag(db: number, schemaPtr: number, outEtagPtr: number, ecap: number, outLenPtr: number): number;
  sqlite3_mvcc_set_head_etag(db: number, schemaPtr: number, etagPtr: number, etagLen: number): number;
  sqlite3_mvcc_head_snapshot(
    db: number,
    schemaPtr: number,
    outTxidPtr: number,
    outHeadPtr: number,
    hcap: number,
    outHlenPtr: number,
    outEtagPtr: number,
    ecap: number,
    outElenPtr: number,
  ): number;
  sqlite3_mvcc_apply_remote_head(
    db: number,
    schemaPtr: number,
    headPtr: number,
    headLen: number,
    etagPtr: number,
    etagLen: number,
    outUpdatedPtr: number,
  ): number;
  sqlite3_mvcc_gc_objects(db: number, schemaPtr: number, compact: number, minKeepTxid: bigint): bigint;
  db_engine_reclaim_epoch(): void;
}

class NoopVfs implements LocalVfs {
  exists() { return 0; }
  open() { return -1; }
  close() { return 0; }
  size() { return -1n; }
  pread() { return -1n; }
  pwrite() { return -1n; }
  truncate() { return -1; }
  sync() { return 0; }
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let idx = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (idx < items.length) {
        const cur = items[idx++];
        await fn(cur);
      }
    }),
  );
}

export class MvccDatabase {
  private readonly adapter: ObjectStoreAdapter;
  private readonly vfs: LocalVfs;
  private readonly allowRemoteWrites: boolean;
  private readonly maxCachedChunks: number;
  private readonly maxConcurrency: number;
  private readonly exp: MvccWasmExports;

  private db = 0;
  private nextHandle = 1;
  private readonly handleToUri = new Map<number, string>();
  private readonly handleRelKey = new Map<number, string>();
  private readonly schemaUris = new Map<string, string>();

  // Head cache: `${uri}#${relKey}` -> last fetched HeadFetchResult
  private readonly headCache = new Map<string, HeadFetchResult>();
  private readonly pendingInm = new Map<string, string>();
  // 64 KiB aligned chunk LRU cache: `${uri}#${segHex}:${chunkIdx}` -> Uint8Array | null
  private readonly chunkCache = new Map<string, Uint8Array | null>();

  // Staged async write buffers populated during COMMIT and flushed immediately after
  private stagedSegs: Array<{ uri: string; segId: bigint; data: Uint8Array }> = [];
  private stagedHeads: Array<{ uri: string; relKey: string; expEtag: string; data: Uint8Array }> = [];
  private stagedDeletes: Array<{ uri: string; segId: bigint }> = [];

  // Per-handle async mutex so concurrent `Promise.all([db.query(...), db.query(...)])` calls
  // (e.g. SSR hydration or Node scripts) never interleave `wasm_obj_clear_misses()` / `resolveMisses()`.
  private opChain: Promise<void> = Promise.resolve();

  // Diagnostic stats
  public stats = { headGets: 0, chunkGets: 0, chunkHits: 0, segPuts: 0, headCas: 0 };

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.opChain;
    this.opChain = prev.then(() => next);
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  constructor(opts: MvccDatabaseOptions) {
    this.adapter = opts.adapter;
    this.vfs = opts.vfs ?? new NoopVfs();
    this.allowRemoteWrites = opts.allowRemoteWrites ?? false;
    this.maxCachedChunks = opts.maxCachedChunks ?? 256;
    this.maxConcurrency = opts.maxConcurrency ?? 6;

    const self = this;
    let mem: WebAssembly.Memory;
    const readStr = (p: number, n: number) => td.decode(new Uint8Array(mem.buffer, p, n));

    const imports: WebAssembly.Imports = {
      env: {
        host_unix_millis: () => BigInt(Date.now()),
        host_local_offset_seconds: () => -new Date().getTimezoneOffset() * 60,

        host_io_exists: (p: number, n: number) => self.vfs.exists(readStr(p, n)),
        host_io_open: (p: number, n: number, flags: number) => self.vfs.open(readStr(p, n), flags !== 0),
        host_io_close: (fd: number) => self.vfs.close(fd),
        host_io_size: (fd: number) => self.vfs.size(fd),
        host_io_pread: (fd: number, buf: number, len: number, off: bigint) =>
          self.vfs.pread(fd, new Uint8Array(mem.buffer, buf, len), off),
        host_io_pwrite: (fd: number, buf: number, len: number, off: bigint) =>
          self.vfs.pwrite(fd, new Uint8Array(mem.buffer, buf, len), off),
        host_io_sync: (fd: number) => self.vfs.sync(fd),
        host_io_truncate: (fd: number, sz: bigint) => self.vfs.truncate(fd, sz),

        host_obj_open: (uriPtr: number, uriLen: number) => {
          const uri = baseObjUri(readStr(uriPtr, uriLen));
          const h = self.nextHandle++;
          self.handleToUri.set(h, uri);
          self.handleRelKey.set(h, "meta/head");
          return h;
        },
        host_obj_close: (_h: number) => {
          // Keep handleToUri intact so misses recorded before a failed open/attach unwind can resolve.
        },
        host_obj_set_head_rel_key: (h: number, kp: number, kl: number) => {
          if (!self.handleToUri.has(h)) return -1;
          self.handleRelKey.set(h, readStr(kp, kl).replace(/^\/+/, ""));
          return 0;
        },
        host_obj_get_head: (
          h: number,
          inmPtr: number,
          inmLen: number,
          outData: number,
          dataCap: number,
          outEtag: number,
          etagCap: number,
          outElenPtr: number,
        ) => {
          const uri = self.handleToUri.get(h);
          if (!uri) return -1;
          const relKey = self.handleRelKey.get(h) || "meta/head";
          const cacheKey = `${uri}#${relKey}`;
          const inm = inmPtr && inmLen > 0 ? readStr(inmPtr, inmLen) : "";
          const entry = self.headCache.get(cacheKey);
          if (!entry) {
            self.pendingInm.set(cacheKey, inm);
            return DB_OBJ_MISS;
          }
          if (entry.status === 304) {
            self.headCache.delete(cacheKey);
            return -4;
          }
          if (entry.status === 404) return -3;
          if (inm && entry.etag && entry.etag === inm) return -4;
          const n = Math.min(entry.data.length, dataCap);
          new Uint8Array(mem.buffer, outData, n).set(entry.data.subarray(0, n));
          const eb = te.encode(entry.etag);
          const en = Math.min(eb.length, etagCap);
          if (en > 0) new Uint8Array(mem.buffer, outEtag, en).set(eb.subarray(0, en));
          new DataView(mem.buffer).setUint32(outElenPtr, en, true);
          return n;
        },
        host_obj_read_page: (h: number, segId: bigint, pageIdx: bigint, outPtr: number, cap: number) => {
          const uri = self.handleToUri.get(h);
          if (!uri) return -1;
          const pIdx = Number(pageIdx);
          const chunkIdx = Math.floor(pIdx / CHUNK_PAGES);
          const key = `${uri}#${hex16(segId)}:${chunkIdx}`;
          if (!self.chunkCache.has(key)) return DB_OBJ_MISS;
          const chunk = self.chunkCache.get(key)!;
          // Refresh LRU order
          self.chunkCache.delete(key);
          self.chunkCache.set(key, chunk);
          if (!chunk) return -3;
          const offInChunk = (pIdx - chunkIdx * CHUNK_PAGES) * PAGE_SIZE;
          if (offInChunk >= chunk.length) return -3;
          const n = Math.min(PAGE_SIZE, chunk.length - offInChunk, cap);
          new Uint8Array(mem.buffer, outPtr, n).set(chunk.subarray(offInChunk, offInChunk + n));
          self.stats.chunkHits++;
          return n;
        },
        host_obj_put_seg: (h: number, segId: bigint, dataPtr: number, dataLen: number) => {
          if (!self.allowRemoteWrites) return -1;
          const uri = self.handleToUri.get(h);
          if (!uri) return -1;
          const bytes = new Uint8Array(mem.buffer, dataPtr, dataLen).slice();
          self.stagedSegs.push({ uri, segId, data: bytes });
          self.cacheSegmentChunks(uri, segId, bytes);
          return 0;
        },
        host_obj_cas_head: (
          h: number,
          expPtr: number,
          expLen: number,
          dataPtr: number,
          dataLen: number,
          outEtag: number,
          etagCap: number,
        ) => {
          if (!self.allowRemoteWrites) return -1;
          const uri = self.handleToUri.get(h);
          if (!uri) return -1;
          const relKey = self.handleRelKey.get(h) || "meta/head";
          const expEtag = expPtr && expLen > 0 ? readStr(expPtr, expLen) : "";
          const bytes = new Uint8Array(mem.buffer, dataPtr, dataLen).slice();
          self.stagedHeads.push({ uri, relKey, expEtag, data: bytes });
          const synth = `"__staged-${self.stagedHeads.length}"`;
          const eb = te.encode(synth);
          const en = Math.min(eb.length, etagCap);
          new Uint8Array(mem.buffer, outEtag, en).set(eb.subarray(0, en));
          self.headCache.set(`${uri}#${relKey}`, { status: 200, data: bytes, etag: synth });
          return en;
        },
        host_obj_delete_seg: (h: number, segId: bigint) => {
          if (!self.allowRemoteWrites) return -1;
          const uri = self.handleToUri.get(h);
          if (!uri) return -1;
          self.stagedDeletes.push({ uri, segId });
          return 0;
        },
        host_obj_get_meta: () => -3,
        host_obj_cas_meta: () => -1,
        host_obj_delete_meta: () => -1,
      },
    };

    const inst = new WebAssembly.Instance(opts.wasmModule, imports);
    this.exp = inst.exports as MvccWasmExports;
    mem = this.exp.memory;
  }

  get isOpen(): boolean {
    return this.db !== 0;
  }

  hasSchema(schema: string): boolean {
    return this.schemaUris.has(schema);
  }

  private putChunkCache(key: string, chunk: Uint8Array | null): void {
    if (this.chunkCache.has(key)) {
      this.chunkCache.delete(key);
    } else if (this.chunkCache.size >= this.maxCachedChunks) {
      const oldest = this.chunkCache.keys().next().value;
      if (oldest !== undefined) this.chunkCache.delete(oldest);
    }
    this.chunkCache.set(key, chunk);
  }

  private cacheSegmentChunks(uri: string, segId: bigint, bytes: Uint8Array): void {
    const segHex = hex16(segId);
    const nChunks = Math.ceil(bytes.length / CHUNK_BYTES);
    for (let ci = 0; ci < nChunks; ci++) {
      const start = ci * CHUNK_BYTES;
      const end = Math.min(start + CHUNK_BYTES, bytes.length);
      this.putChunkCache(`${uri}#${segHex}:${ci}`, bytes.subarray(start, end).slice());
    }
  }

  private allocCString(str: string): { ptr: number; len: number } {
    const bytes = te.encode(str);
    const ptr = this.exp.wasm_alloc(bytes.length + 1);
    if (!ptr) throw new Error("WASM out of memory");
    const u8 = new Uint8Array(this.exp.memory.buffer, ptr, bytes.length + 1);
    u8.set(bytes, 0);
    u8[bytes.length] = 0;
    return { ptr, len: bytes.length };
  }

  private readCString(ptr: number): string {
    if (!ptr) return "";
    const u8 = new Uint8Array(this.exp.memory.buffer);
    let end = ptr;
    while (u8[end] !== 0) end++;
    return td.decode(u8.subarray(ptr, end));
  }

  private discardStaged(): void {
    for (const seg of this.stagedSegs) {
      const segHex = hex16(seg.segId);
      const nChunks = Math.ceil(seg.data.length / CHUNK_BYTES);
      for (let ci = 0; ci < nChunks; ci++) {
        this.chunkCache.delete(`${seg.uri}#${segHex}:${ci}`);
      }
    }
    this.stagedSegs = [];
    this.stagedHeads = [];
    this.stagedDeletes = [];
  }

  private async resolveMisses(): Promise<{ count: number; missingSegments: Array<{ uri: string; segId: bigint }> }> {
    const n = this.exp.wasm_obj_miss_count();
    if (n === 0) return { count: 0, missingSegments: [] };

    const headKeys = new Map<string, { uri: string; relKey: string; inm: string }>();
    const chunkTasks = new Map<string, { uri: string; segId: bigint; chunkIdx: number }>();

    for (let i = 0; i < n; i++) {
      const h = this.exp.wasm_obj_miss_handle(i);
      const kind = this.exp.wasm_obj_miss_kind(i);
      const seg = this.exp.wasm_obj_miss_seg(i);
      const page = this.exp.wasm_obj_miss_page(i);
      const uri = this.handleToUri.get(h);
      if (!uri) continue;
      if (kind === WASM_MISS_KIND_HEAD) {
        const relKey = this.handleRelKey.get(h) || "meta/head";
        const cacheKey = `${uri}#${relKey}`;
        const inm = this.pendingInm.get(cacheKey) || "";
        this.pendingInm.delete(cacheKey);
        headKeys.set(cacheKey, { uri, relKey, inm });
      } else if (kind === WASM_MISS_KIND_PAGE) {
        const chunkIdx = Math.floor(Number(page) / CHUNK_PAGES);
        const key = `${uri}#${hex16(seg)}:${chunkIdx}`;
        if (!this.chunkCache.has(key)) {
          chunkTasks.set(key, { uri, segId: seg, chunkIdx });
        }
      }
    }

    const missingSegments: Array<{ uri: string; segId: bigint }> = [];
    const tasks: Array<() => Promise<void>> = [];

    for (const [cacheKey, info] of headKeys.entries()) {
      tasks.push(async () => {
        const res = await this.adapter.getHead(info.uri, info.relKey, info.inm || undefined);
        this.stats.headGets++;
        this.headCache.set(cacheKey, res);
      });
    }

    for (const [chunkKey, info] of chunkTasks.entries()) {
      tasks.push(async () => {
        const buf = await this.adapter.getRange(
          info.uri,
          info.segId,
          info.chunkIdx * CHUNK_BYTES,
          CHUNK_BYTES,
        );
        this.stats.chunkGets++;
        if (buf === null) {
          missingSegments.push({ uri: info.uri, segId: info.segId });
        }
        this.putChunkCache(chunkKey, buf);
      });
    }

    await runPool(tasks, this.maxConcurrency, (t) => t());
    this.exp.wasm_obj_clear_misses();
    return { count: n, missingSegments };
  }

  private async flushStaged(): Promise<PublishedHead[]> {
    if (this.stagedSegs.length === 0 && this.stagedHeads.length === 0 && this.stagedDeletes.length === 0) {
      return [];
    }
    if (!this.adapter.putSeg || !this.adapter.casHead) {
      this.discardStaged();
      throw new Error("ObjectStoreAdapter is read-only");
    }

    const segs = this.stagedSegs;
    const heads = this.stagedHeads;
    const deletes = this.stagedDeletes;
    this.stagedSegs = [];
    this.stagedHeads = [];
    this.stagedDeletes = [];

    const uploaded: Array<{ uri: string; segId: bigint }> = [];
    const putSeg = this.adapter.putSeg.bind(this.adapter);
    const casHead = this.adapter.casHead.bind(this.adapter);
    const deleteSeg = this.adapter.deleteSeg?.bind(this.adapter);

    const cleanupUploaded = async () => {
      if (!deleteSeg) return;
      await Promise.allSettled(uploaded.map((u) => deleteSeg(u.uri, u.segId)));
    };

    try {
      let segErr: { conflict?: boolean } | null = null;
      await runPool(segs, this.maxConcurrency, async (seg) => {
        if (segErr) return;
        const res = await putSeg(seg.uri, seg.segId, seg.data);
        if (!res.ok) {
          segErr = { conflict: res.conflict };
          return;
        }
        uploaded.push({ uri: seg.uri, segId: seg.segId });
        this.stats.segPuts++;
      });
      if (segErr) {
        await cleanupUploaded();
        if ((segErr as { conflict?: boolean }).conflict) throw new CasConflictError("Segment ID collision");
        throw new Error("Failed to upload segment to object storage");
      }

      const publishedByUri = new Map<string, { data: Uint8Array; etag: string }>();
      const realEtagByKey = new Map<string, string>();
      for (const h of heads) {
        const key = `${h.uri}#${h.relKey}`;
        let expEtag = h.expEtag;
        if (expEtag.startsWith('"__staged-') && realEtagByKey.has(key)) {
          expEtag = realEtagByKey.get(key)!;
        }
        const res = await casHead(h.uri, h.relKey, expEtag, h.data);
        if (!res.ok || !res.etag) {
          await cleanupUploaded();
          this.headCache.delete(key);
          if (res.conflict) throw new CasConflictError();
          throw new Error(`CAS meta/head failed for ${h.uri}`);
        }
        this.stats.headCas++;
        realEtagByKey.set(key, res.etag);
        this.headCache.set(key, { status: 200, data: h.data, etag: res.etag });
        publishedByUri.set(h.uri, { data: h.data, etag: res.etag });
      }

      const published: PublishedHead[] = [];
      for (const [schema, uri] of this.schemaUris.entries()) {
        const pub = publishedByUri.get(uri);
        if (pub && this.db) {
          this.setHeadEtag(schema, pub.etag);
          const snap = this.getHeadSnapshot(schema);
          published.push({
            uri,
            schema,
            data: pub.data,
            etag: pub.etag,
            txid: snap.txid,
          });
        }
      }

      if (deleteSeg && deletes.length > 0) {
        await Promise.allSettled(deletes.map((d) => deleteSeg(d.uri, d.segId)));
      }
      return published;
    } catch (err) {
      throw err;
    }
  }

  async open(uri: string): Promise<void> {
    return this.enqueue(async () => {
      const cleanUri = uri.startsWith("s3://") || uri.startsWith("mem://") ? baseObjUri(uri) : uri;
      for (let round = 0; round < 48; round++) {
        this.exp.wasm_obj_clear_misses();
        this.discardStaged();
        const { ptr: uPtr } = this.allocCString(cleanUri);
        const ppDb = this.exp.wasm_alloc(4);
        const rc = this.exp.sqlite3_open_v2(uPtr, ppDb, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0);
        const dbPtr = new DataView(this.exp.memory.buffer).getUint32(ppDb, true);
        this.exp.wasm_free(uPtr);
        this.exp.wasm_free(ppDb);
        if (rc === SQLITE_OK && this.exp.wasm_obj_miss_count() === 0) {
          this.db = dbPtr;
          if (cleanUri.startsWith("s3://") || cleanUri.startsWith("mem://")) {
            this.schemaUris.set("main", cleanUri);
          }
          await this.flushStaged();
          return;
        }
        if (dbPtr) this.exp.sqlite3_close_v2(dbPtr);
        this.discardStaged();
        const { count } = await this.resolveMisses();
        if (count === 0) {
          throw new Error(`sqlite3_open_v2(${cleanUri}) failed with rc=${rc}`);
        }
      }
      throw new Error(`sqlite3_open_v2(${cleanUri}) exceeded miss rounds`);
    });
  }

  async attach(uri: string, alias: string): Promise<void> {
    return this.enqueue(async () => {
      const isObj = uri.startsWith("s3://") || uri.startsWith("mem://");
      const cleanUri = isObj ? baseObjUri(uri) : uri;
      const escaped = cleanUri.replace(/'/g, "''");
      await this.runStatement(`ATTACH DATABASE '${escaped}' AS "${alias.replace(/"/g, '""')}"`, []);
      if (isObj) {
        this.schemaUris.set(alias, cleanUri);
        const cached = this.headCache.get(`${cleanUri}#meta/head`);
        if (cached && cached.status === 200 && cached.etag && !cached.etag.startsWith('"__staged-')) {
          this.setHeadEtag(alias, cached.etag);
        }
      }
    });
  }

  async detach(alias: string): Promise<void> {
    return this.enqueue(async () => {
      await this.runStatement(`DETACH DATABASE "${alias.replace(/"/g, '""')}"`, []);
      this.schemaUris.delete(alias);
    });
  }

  async query<T extends object = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
    return this.enqueue(async () => {
      const { rows } = await this.runStatement<T>(sql, params);
      return rows;
    });
  }

  async queryOne<T extends object = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  async exec(sql: string, params: readonly SqlValue[] = []): Promise<{ changes: number; publishedHeads: PublishedHead[] }> {
    return this.enqueue(async () => {
      const { changes, publishedHeads } = await this.runStatement(sql, params);
      return { changes, publishedHeads };
    });
  }

  /** Execute multiple semicolon-separated DDL/DML statements sequentially (used for schema init). */
  async execScript(sqlScript: string): Promise<PublishedHead[]> {
    return this.enqueue(async () => {
      const stmts = splitSqlStatements(sqlScript);
      const heads = new Map<string, PublishedHead>();
      for (const stmt of stmts) {
        const { publishedHeads } = await this.runStatement(stmt, []);
        for (const h of publishedHeads) heads.set(h.schema, h);
      }
      return [...heads.values()];
    });
  }

  /**
   * Run a read-write multi-statement callback inside an explicit SQLite transaction (`BEGIN`..`COMMIT`).
   * Automatically rolls back, fetches cold pages via `DB_OBJ_MISS`, and replays `fn` cleanly if ANY
   * read or write inside `fn` faults on a cold R2 page. Flushes staged R2 puts on `COMMIT` and returns
   * the newly published `meta/head` bytes + real R2 ETag for every mutated schema.
   *
   * Throws `CasConflictError` if R2 returns HTTP 412 so callers can reload and retry.
   */
  async withWriteTransaction<T>(
    fn: (tx: {
      query<R extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<R[]>;
      queryOne<R extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<R | null>;
      exec(sql: string, params?: readonly SqlValue[]): Promise<number>;
    }) => Promise<T> | T,
  ): Promise<{ result: T; publishedHeads: PublishedHead[] }> {
    return this.enqueue(async () => {
      const txApi = {
        query: async <R extends object = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<R[]> => {
          const res = this.runOnce<R>(sql, params);
          if (this.exp.wasm_obj_miss_count() > 0) throw new InternalMissError();
          if (res.rc !== SQLITE_OK) throw new Error(`SQL error (${res.rc}): ${res.err}`);
          return res.rows;
        },
        queryOne: async <R extends object = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<R | null> => {
          const rows = await txApi.query<R>(sql, params);
          return rows[0] ?? null;
        },
        exec: async (sql: string, params: readonly SqlValue[] = []): Promise<number> => {
          const res = this.runOnce(sql, params);
          if (this.exp.wasm_obj_miss_count() > 0) throw new InternalMissError();
          if (res.rc !== SQLITE_OK) throw new Error(`SQL error (${res.rc}): ${res.err}`);
          return res.changes;
        },
      };

      for (let round = 0; round < 64; round++) {
        this.exp.wasm_obj_clear_misses();
        this.discardStaged();

        const beginRes = this.runOnce("BEGIN", []);
        if (this.exp.wasm_obj_miss_count() > 0) {
          await this.resolveMisses();
          continue;
        }
        if (beginRes.rc !== SQLITE_OK) {
          throw new Error(`BEGIN failed (${beginRes.rc}): ${beginRes.err}`);
        }

        let result: T;
        try {
          result = await fn(txApi);
          const commitRes = this.runOnce("COMMIT", []);
          if (this.exp.wasm_obj_miss_count() > 0) {
            throw new InternalMissError();
          }
          if (commitRes.rc !== SQLITE_OK) {
            throw new Error(`COMMIT failed (${commitRes.rc}): ${commitRes.err}`);
          }
        } catch (err) {
          if (this.exp.sqlite3_get_autocommit(this.db) === 0) {
            this.runOnce("ROLLBACK", []);
          }
          this.discardStaged();
          if (err instanceof InternalMissError || this.exp.wasm_obj_miss_count() > 0) {
            const { count, missingSegments } = await this.resolveMisses();
            if (missingSegments.length > 0) {
              throw new SegmentNotFoundError(missingSegments[0].uri, missingSegments[0].segId);
            }
            if (count === 0) throw err;
            continue;
          }
          throw err;
        }

        const publishedHeads = await this.flushStaged();
        return { result, publishedHeads };
      }
      throw new Error("Transaction exceeded maximum cold-page fault rounds");
    });
  }

  private async runStatement<T extends object = SqlRow>(
    sql: string,
    params: readonly SqlValue[],
  ): Promise<{ rows: T[]; changes: number; publishedHeads: PublishedHead[] }> {
    let segRetries = 0;
    for (let round = 0; round < 256; round++) {
      this.exp.wasm_obj_clear_misses();
      const res = this.runOnce<T>(sql, params);
      if (this.exp.wasm_obj_miss_count() > 0) {
        this.discardStaged();
        const { missingSegments } = await this.resolveMisses();
        if (missingSegments.length > 0 && segRetries < 2) {
          segRetries++;
          // A retired segment was 404'd after compaction; sync latest meta/head for affected schemas.
          for (const [schema, uri] of this.schemaUris.entries()) {
            if (missingSegments.some((m) => m.uri === uri)) {
              this.invalidateHeadCache(schema);
              await this.syncRemoteUnlocked(schema);
            }
          }
        }
        continue;
      }
      if (res.rc !== SQLITE_OK) {
        this.discardStaged();
        throw new Error(`SQL error (${res.rc}): ${res.err}`);
      }
      const publishedHeads = await this.flushStaged();
      return { rows: res.rows, changes: res.changes, publishedHeads };
    }
    throw new Error(`Statement exceeded 256 miss rounds: ${sql.slice(0, 120)}`);
  }

  private runOnce<T extends object = SqlRow>(
    sql: string,
    params: readonly SqlValue[],
  ): { rc: number; err: string; rows: T[]; changes: number } {
    if (!this.db) throw new Error("Database is not open");
    const { ptr: sPtr, len: sLen } = this.allocCString(sql);
    const ppStmt = this.exp.wasm_alloc(4);
    const prepRc = this.exp.sqlite3_prepare_v2(this.db, sPtr, sLen, ppStmt, 0);
    const stmt = new DataView(this.exp.memory.buffer).getUint32(ppStmt, true);
    this.exp.wasm_free(sPtr);
    this.exp.wasm_free(ppStmt);
    if (prepRc !== SQLITE_OK) {
      return { rc: prepRc, err: this.readCString(this.exp.sqlite3_errmsg(this.db)), rows: [], changes: 0 };
    }
    if (!stmt) {
      return { rc: SQLITE_OK, err: "", rows: [], changes: 0 };
    }

    const allocs: number[] = [];
    try {
      for (let i = 0; i < params.length; i++) {
        const v = params[i];
        const idx = i + 1;
        if (v === null || v === undefined) {
          this.exp.sqlite3_bind_null(stmt, idx);
        } else if (typeof v === "number") {
          if (Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) {
            this.exp.sqlite3_bind_int(stmt, idx, v);
          } else if (Number.isSafeInteger(v)) {
            this.exp.sqlite3_bind_int64(stmt, idx, BigInt(v));
          } else {
            this.exp.sqlite3_bind_double(stmt, idx, v);
          }
        } else if (typeof v === "string") {
          const { ptr, len } = this.allocCString(v);
          allocs.push(ptr);
          this.exp.sqlite3_bind_text(stmt, idx, ptr, len, 0);
        } else if (v instanceof Uint8Array) {
          const ptr = this.exp.wasm_alloc(Math.max(1, v.length));
          allocs.push(ptr);
          if (v.length > 0) new Uint8Array(this.exp.memory.buffer, ptr, v.length).set(v);
          this.exp.sqlite3_bind_blob(stmt, idx, ptr, v.length, 0);
        } else {
          throw new Error(`Unsupported SQL bind parameter type: ${typeof v}`);
        }
      }

      const rows: T[] = [];
      let colNames: string[] | null = null;
      while (true) {
        const sr = this.exp.sqlite3_step(stmt);
        if (sr === SQLITE_ROW) {
          const nc = this.exp.sqlite3_column_count(stmt);
          if (!colNames) {
            colNames = [];
            for (let c = 0; c < nc; c++) {
              colNames.push(this.readCString(this.exp.sqlite3_column_name(stmt, c)));
            }
          }
          const row: Record<string, SqlValue> = {};
          for (let c = 0; c < nc; c++) {
            const t = this.exp.sqlite3_column_type(stmt, c);
            if (t === SQLITE_NULL) {
              row[colNames[c]] = null;
            } else if (t === SQLITE_INTEGER) {
              row[colNames[c]] = Number(this.exp.sqlite3_column_int64(stmt, c));
            } else if (t === SQLITE_FLOAT) {
              row[colNames[c]] = this.exp.sqlite3_column_double(stmt, c);
            } else if (t === SQLITE_TEXT) {
              const p = this.exp.sqlite3_column_text(stmt, c);
              const n = this.exp.sqlite3_column_bytes(stmt, c);
              row[colNames[c]] = n > 0 ? td.decode(new Uint8Array(this.exp.memory.buffer, p, n)) : "";
            } else if (t === SQLITE_BLOB) {
              const p = this.exp.sqlite3_column_blob(stmt, c);
              const n = this.exp.sqlite3_column_bytes(stmt, c);
              row[colNames[c]] = n > 0 ? new Uint8Array(this.exp.memory.buffer, p, n).slice() : new Uint8Array(0);
            }
          }
          rows.push(row as T);
        } else if (sr === SQLITE_DONE) {
          return { rc: SQLITE_OK, err: "", rows, changes: this.exp.sqlite3_changes(this.db) };
        } else {
          return {
            rc: sr,
            err: this.readCString(this.exp.sqlite3_errmsg(this.db)),
            rows: [],
            changes: 0,
          };
        }
      }
    } finally {
      this.exp.sqlite3_finalize(stmt);
      for (const p of allocs) this.exp.wasm_free(p);
    }
  }

  setHeadEtag(schema: string, etag: string): void {
    const { ptr: sPtr } = this.allocCString(schema);
    const { ptr: ePtr, len: eLen } = this.allocCString(etag);
    const rc = this.exp.sqlite3_mvcc_set_head_etag(this.db, sPtr, ePtr, eLen);
    this.exp.wasm_free(sPtr);
    this.exp.wasm_free(ePtr);
    if (rc !== SQLITE_OK) throw new Error(`sqlite3_mvcc_set_head_etag(${schema}) failed rc=${rc}`);
  }

  getHeadSnapshot(schema: string): { txid: bigint; head: Uint8Array; etag: string } {
    const { ptr: sPtr } = this.allocCString(schema);
    const pTxid = this.exp.wasm_alloc(8);
    const pHead = this.exp.wasm_alloc(PAGE_SIZE);
    const pHlen = this.exp.wasm_alloc(4);
    const pEtag = this.exp.wasm_alloc(256);
    const pElen = this.exp.wasm_alloc(4);
    try {
      const rc = this.exp.sqlite3_mvcc_head_snapshot(
        this.db,
        sPtr,
        pTxid,
        pHead,
        PAGE_SIZE,
        pHlen,
        pEtag,
        256,
        pElen,
      );
      if (rc !== SQLITE_OK) throw new Error(`sqlite3_mvcc_head_snapshot(${schema}) failed rc=${rc}`);
      const dv = new DataView(this.exp.memory.buffer);
      const txid = dv.getBigUint64(pTxid, true);
      const hlen = dv.getInt32(pHlen, true);
      const elen = dv.getInt32(pElen, true);
      const head = new Uint8Array(this.exp.memory.buffer, pHead, hlen).slice();
      const etag = elen > 0 ? td.decode(new Uint8Array(this.exp.memory.buffer, pEtag, elen)) : "";
      return { txid, head, etag };
    } finally {
      this.exp.wasm_free(sPtr);
      this.exp.wasm_free(pTxid);
      this.exp.wasm_free(pHead);
      this.exp.wasm_free(pHlen);
      this.exp.wasm_free(pEtag);
      this.exp.wasm_free(pElen);
    }
  }

  invalidateHeadCache(schema: string): void {
    const uri = this.schemaUris.get(schema);
    if (uri) this.headCache.delete(`${uri}#meta/head`);
  }

  /** Conditional `GET meta/head` (`If-None-Match` -> 304). Returns true if the remote head advanced. */
  async syncRemote(schema: string): Promise<boolean> {
    return this.enqueue(() => this.syncRemoteUnlocked(schema));
  }

  private async syncRemoteUnlocked(schema: string): Promise<boolean> {
    if (!this.schemaUris.has(schema)) return false;
    this.invalidateHeadCache(schema);
    for (let round = 0; round < 32; round++) {
      this.exp.wasm_obj_clear_misses();
      const { ptr: sPtr } = this.allocCString(schema);
      const pUpd = this.exp.wasm_alloc(4);
      const rc = this.exp.sqlite3_mvcc_sync_remote(this.db, sPtr, pUpd);
      const updated = new DataView(this.exp.memory.buffer).getInt32(pUpd, true);
      this.exp.wasm_free(sPtr);
      this.exp.wasm_free(pUpd);
      if (this.exp.wasm_obj_miss_count() > 0) {
        await this.resolveMisses();
        continue;
      }
      if (rc !== SQLITE_OK) {
        throw new Error(`sqlite3_mvcc_sync_remote(${schema}) failed rc=${rc}: ${this.readCString(this.exp.sqlite3_errmsg(this.db))}`);
      }
      return updated === 1;
    }
    throw new Error(`syncRemote(${schema}) exceeded miss rounds`);
  }

  /** Directly apply a pushed 4 KiB `meta/head` + ETag with zero `GET meta/head` calls. */
  async applyRemoteHead(schema: string, headBytes: Uint8Array, etag: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.schemaUris.has(schema)) return false;
      for (let round = 0; round < 32; round++) {
        this.exp.wasm_obj_clear_misses();
        const { ptr: sPtr } = this.allocCString(schema);
        const pHead = this.exp.wasm_alloc(headBytes.length);
        new Uint8Array(this.exp.memory.buffer, pHead, headBytes.length).set(headBytes);
        const { ptr: ePtr, len: eLen } = this.allocCString(etag);
        const pUpd = this.exp.wasm_alloc(4);
        const rc = this.exp.sqlite3_mvcc_apply_remote_head(
          this.db,
          sPtr,
          pHead,
          headBytes.length,
          ePtr,
          eLen,
          pUpd,
        );
        const updated = new DataView(this.exp.memory.buffer).getInt32(pUpd, true);
        this.exp.wasm_free(sPtr);
        this.exp.wasm_free(pHead);
        this.exp.wasm_free(ePtr);
        this.exp.wasm_free(pUpd);
        if (this.exp.wasm_obj_miss_count() > 0) {
          await this.resolveMisses();
          continue;
        }
        if (rc !== SQLITE_OK) {
          throw new Error(`sqlite3_mvcc_apply_remote_head(${schema}) failed rc=${rc}`);
        }
        const uri = this.schemaUris.get(schema);
        if (uri) this.headCache.set(`${uri}#meta/head`, { status: 200, data: headBytes.slice(), etag });
        return updated === 1;
      }
      throw new Error(`applyRemoteHead(${schema}) exceeded miss rounds`);
    });
  }

  async gcObjects(schema: string, compact = true, minKeepTxid = 0n): Promise<number> {
    return this.enqueue(async () => {
      if (!this.schemaUris.has(schema)) return 0;
      for (let round = 0; round < 32; round++) {
        this.exp.wasm_obj_clear_misses();
        this.discardStaged();
        const { ptr: sPtr } = this.allocCString(schema);
        const deleted = this.exp.sqlite3_mvcc_gc_objects(this.db, sPtr, compact ? 1 : 0, minKeepTxid);
        this.exp.wasm_free(sPtr);
        if (this.exp.wasm_obj_miss_count() > 0) {
          this.discardStaged();
          await this.resolveMisses();
          continue;
        }
        if (deleted < 0n) throw new Error(`sqlite3_mvcc_gc_objects(${schema}) failed rc=${deleted}`);
        await this.flushStaged();
        return Number(deleted);
      }
      throw new Error(`gcObjects(${schema}) exceeded miss rounds`);
    });
  }

  releaseMemory(): void {
    if (this.db) {
      this.exp.sqlite3_db_release_memory(this.db);
      this.exp.db_engine_reclaim_epoch();
    }
  }

  close(): void {
    if (this.db) {
      this.exp.sqlite3_close_v2(this.db);
      this.db = 0;
    }
    this.schemaUris.clear();
    this.vfs.dispose?.();
  }
}

class InternalMissError extends Error {
  constructor() {
    super("Internal DB_OBJ_MISS unwind");
  }
}

/** Split a SQL script into individual statements (handling quotes and `--` comments). */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSq = false;
  let inDq = false;
  let inLineComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        cur += ch;
      }
      continue;
    }
    if (!inSq && !inDq && ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (inSq) {
      cur += ch;
      if (ch === "'" && next === "'") {
        cur += next;
        i++;
      } else if (ch === "'") {
        inSq = false;
      }
      continue;
    }
    if (inDq) {
      cur += ch;
      if (ch === '"' && next === '"') {
        cur += next;
        i++;
      } else if (ch === '"') {
        inDq = false;
      }
      continue;
    }
    if (ch === "'") {
      inSq = true;
      cur += ch;
    } else if (ch === '"') {
      inDq = true;
      cur += ch;
    } else if (ch === ";") {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}
