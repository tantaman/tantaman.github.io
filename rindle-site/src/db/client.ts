// Main-thread browser client for sqlite-mvcc:
//   - Spawns `db.worker.ts` (Dedicated Web Worker with `sqlite_mvcc_lib.wasm`, Cache API chunks,
//     and OPFS `local_explore`).
//   - Provides a reactive query cache with table-level invalidation so mounted React components
//     re-run only affected SQL queries (~1-3 ms locally) after mutations or remote syncs.
//   - Dispatches all writes through `POST /api/mutate`, immediately applies returned 4 KiB
//     `meta/head` bytes via `applyRemoteHeads` (zero `GET meta/head`), and notifies `<Toaster>`
//     on any rejection.
//   - Refreshes remote heads on window focus / visibilitychange (rate-limited) so cross-device
//     edits appear promptly without persistent WebSockets.

import type { MutationArgsMap, MutationName } from "../../shared/mutation-schemas.ts";
import type { QueryContext } from "../../shared/auth.ts";
import { ensureDevelopmentSession } from "../auth-client.ts";
import { clearSearchApiCache } from "../lib/search-api.ts";
import type {
  BoundQuery,
  MutateResponsePayload,
  SqlRow,
  SqlRunner,
  SqlValue,
  WorkerRequest,
  WorkerResponse,
} from "./types.ts";

export interface RejectionEvent {
  name: string;
  args: unknown;
}

type RejectionHandler = (envelope: RejectionEvent, reason: string) => void;
const rejectionHandlers = new Set<RejectionHandler>();

export function onRejection(handler: RejectionHandler): () => void {
  rejectionHandlers.add(handler);
  return () => {
    rejectionHandlers.delete(handler);
  };
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export type MutateClient = {
  [K in MutationName]: (args: MutationArgsMap[K]) => Promise<MutateResponsePayload>;
};

export interface TableChangeListener {
  tables: readonly string[];
  onChange: () => void;
}

type WorkerCallPayload = WorkerRequest extends infer R
  ? R extends { id: number }
    ? Omit<R, "id">
    : never
  : never;

const SYNC_COOLDOWN_MS = 10_000;
const PERIODIC_SYNC_MS = 60_000;

export class BrowserDbClient {
  private readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Set<TableChangeListener>();
  private readonly cache = new Map<string, { data: unknown; version: number }>();
  private readonly tableVersions = new Map<string, number>();
  private versionSeq = 0;
  private globalVersion = 0;
  private lastSyncAt = 0;
  private syncInFlight: Promise<boolean> | null = null;

  public readonly admin: boolean;
  public readonly userId: string;
  public readonly runner: SqlRunner;
  public readonly mutate: MutateClient;

  constructor(worker: Worker, admin: boolean, userId: string) {
    this.worker = worker;
    this.admin = admin;
    this.userId = userId;

    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error));
    };

    this.worker.onerror = (event) => {
      const err = new Error(event.message || "Database worker error");
      for (const entry of this.pending.values()) entry.reject(err);
      this.pending.clear();
    };

    this.runner = {
      admin: this.admin,
      isBrowser: true,
      query: <T extends object = SqlRow>(sql: string, params: readonly SqlValue[] = []) =>
        this.call<T[]>({ type: "query", sql, params }),
      queryOne: async <T extends object = SqlRow>(
        sql: string,
        params: readonly SqlValue[] = [],
      ): Promise<T | null> => {
        const rows = await this.call<T[]>({ type: "query", sql, params });
        return rows[0] ?? null;
      },
    };

    this.mutate = new Proxy({} as MutateClient, {
      get: (_target, prop: string) => {
        return (args: unknown) => this.runMutation(prop as MutationName, args);
      },
    });
  }

  private call<T>(req: WorkerCallPayload): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
      });
      this.worker.postMessage({ ...req, id });
    });
  }

  async init(origin: string): Promise<void> {
    await this.call({
      type: "init",
      admin: this.admin,
      userKey: this.userId || "anonymous",
      origin,
    });
    this.lastSyncAt = Date.now();
    this.installRefreshHooks();
  }

  private installRefreshHooks(): void {
    if (typeof window === "undefined") return;
    const maybeSync = () => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - this.lastSyncAt < SYNC_COOLDOWN_MS) return;
      void this.syncRemote();
    };
    window.addEventListener("focus", maybeSync);
    document.addEventListener("visibilitychange", maybeSync);
    window.setInterval(maybeSync, PERIODIC_SYNC_MS);
  }

  /** Version stamp for a set of tables (used to know whether a cached query result is fresh). */
  versionFor(tables: readonly string[]): number {
    let max = this.globalVersion;
    for (const t of tables) {
      const v = this.tableVersions.get(t) ?? 0;
      if (v > max) max = v;
    }
    return max;
  }

  getCached<TData>(key: string, tables: readonly string[]): { hit: true; data: TData } | { hit: false } {
    const entry = this.cache.get(key);
    if (!entry) return { hit: false };
    if (entry.version < this.versionFor(tables)) return { hit: false };
    return { hit: true, data: entry.data as TData };
  }

  seedFromSsr(entries: Record<string, unknown>): void {
    for (const [key, data] of Object.entries(entries)) {
      if (!this.cache.has(key)) {
        this.cache.set(key, { data, version: this.globalVersion });
      }
    }
  }

  async runQuery<TArgs, TData>(bound: BoundQuery<TArgs, TData>): Promise<TData> {
    const ver = this.versionFor(bound.def.tables);
    const cached = this.cache.get(bound.key);
    if (cached && cached.version >= ver) {
      return cached.data as TData;
    }
    const data = await bound.def.run(this.runner, bound.args);
    this.cache.set(bound.key, { data, version: this.versionFor(bound.def.tables) });
    return data;
  }

  async ensure(queries: readonly BoundQuery<any, any>[]): Promise<void> {
    await Promise.all(queries.map((q) => this.runQuery(q)));
  }

  subscribe(tables: readonly string[], onChange: () => void): () => void {
    const entry: TableChangeListener = { tables, onChange };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  invalidateTables(tables: readonly string[]): void {
    const next = ++this.versionSeq;
    const set = new Set(tables);
    for (const t of set) {
      this.tableVersions.set(t, next);
    }
    for (const listener of this.listeners) {
      if (listener.tables.some((t) => set.has(t))) {
        listener.onChange();
      }
    }
  }

  invalidateAll(): void {
    this.globalVersion = ++this.versionSeq;
    for (const listener of this.listeners) {
      listener.onChange();
    }
  }

  async syncRemote(force = false): Promise<boolean> {
    if (!force && this.syncInFlight) return this.syncInFlight;
    const schemas: Array<"main" | "priv"> = this.admin ? ["main", "priv"] : ["main"];
    const p = this.call<{ changed: boolean }>({ type: "sync", schemas })
      .then((res) => {
        this.lastSyncAt = Date.now();
        if (res.changed) this.invalidateAll();
        return res.changed;
      })
      .catch(() => false)
      .finally(() => {
        this.syncInFlight = null;
      });
    this.syncInFlight = p;
    return p;
  }

  /** Execute local OPFS statements inside `local_explore` and reactively update subscribed hooks. */
  async writeLocal(
    statements: Array<{ sql: string; params?: readonly SqlValue[] }>,
    invalidatedTables: readonly string[],
  ): Promise<void> {
    await this.call({ type: "execLocal", statements });
    this.invalidateTables(invalidatedTables);
  }

  async clearPrivateCache(): Promise<void> {
    await this.call({ type: "clearPrivateCache" });
  }

  private async runMutation(name: MutationName, args: unknown): Promise<MutateResponsePayload> {
    try {
      const res = await fetch("/api/mutate", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, args }),
      });

      const contentType = res.headers.get("Content-Type") || "";
      const payload = contentType.includes("application/json")
        ? ((await res.json()) as { error?: string } & Partial<MutateResponsePayload>)
        : { error: await res.text() };

      if (!res.ok || !payload.ok) {
        const reason = payload.error || `Mutation "${name}" failed (HTTP ${res.status}).`;
        for (const handler of rejectionHandlers) handler({ name, args }, reason);
        throw new Error(reason);
      }

      const headsToApply: Array<{ schema: "main" | "priv"; data: Uint8Array; etag: string }> = [];
      if (payload.heads?.public) {
        headsToApply.push({
          schema: "main",
          data: decodeBase64(payload.heads.public.dataB64),
          etag: payload.heads.public.etag,
        });
      }
      if (this.admin && payload.heads?.private) {
        headsToApply.push({
          schema: "priv",
          data: decodeBase64(payload.heads.private.dataB64),
          etag: payload.heads.private.etag,
        });
      }
      if (headsToApply.length > 0) {
        await this.call({ type: "applyRemoteHeads", heads: headsToApply });
        this.lastSyncAt = Date.now();
      }
      clearSearchApiCache();

      if (payload.invalidatedTables && payload.invalidatedTables.length > 0) {
        this.invalidateTables(payload.invalidatedTables);
      } else {
        this.invalidateAll();
      }

      return payload as MutateResponsePayload;
    } catch (err) {
      // Ensure network errors also surface in Toaster (server HTTP errors already notified above).
      if (err instanceof TypeError) {
        const reason = err.message || "Network error during mutation.";
        for (const handler of rejectionHandlers) handler({ name, args }, reason);
      }
      throw err;
    }
  }
}

/** Live binding assigned once `bootClient()` resolves — mirrors the previous `app.mutate.*` API. */
export let app: BrowserDbClient;
let queryContext: QueryContext = { user: undefined };
let bootPromise: Promise<BrowserDbClient> | undefined;

export function currentQueryContext(): QueryContext {
  return queryContext;
}

async function bootClientInner(): Promise<BrowserDbClient> {
  const sessionResult = await ensureDevelopmentSession();
  const user = sessionResult.data?.user;
  const userId = user?.id ?? "";
  const admin = user?.role === "admin";
  queryContext = {
    user: user ? { role: user.role } : undefined,
  };

  const worker = new Worker(new URL("./db.worker.ts", import.meta.url), { type: "module" });
  const client = new BrowserDbClient(worker, admin, userId);
  await client.init(window.location.origin);
  return client;
}

export function bootClient(): Promise<BrowserDbClient> {
  if (!bootPromise) {
    bootPromise = bootClientInner().then((ready) => {
      app = ready;
      return ready;
    });
  }
  return bootPromise;
}
