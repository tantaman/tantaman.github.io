// Core types for the sqlite-mvcc query layer, browser Web Worker protocol, and mutation API.

import type { SqlRow, SqlValue } from "./mvcc-driver.ts";

export type { SqlRow, SqlValue };

export interface SqlRunner {
  query<T extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  queryOne<T extends object = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<T | null>;
  /** True when the acting principal is an administrator and the `priv` database is attached. */
  readonly admin: boolean;
  /** True when running in the browser (enables capability-URL fallback fetches for unlisted pastes). */
  readonly isBrowser: boolean;
  /** True on server-side exact-ID capability reads (e.g. SSR for unlisted `/paste/:id` URLs). */
  readonly capabilityRead?: boolean;
}

export interface QueryDef<TArgs, TData> {
  readonly name: string;
  readonly tables: readonly string[];
  readonly empty: TData;
  readonly parseArgs: (raw: unknown) => TArgs;
  readonly run: (runner: SqlRunner, args: TArgs) => Promise<TData>;
}

export interface BoundQuery<TArgs = unknown, TData = unknown> {
  readonly def: QueryDef<TArgs, TData>;
  readonly args: TArgs;
  readonly key: string;
}

export interface QueryFactory<TArgs, TData> {
  (args: TArgs): BoundQuery<TArgs, TData>;
  readonly def: QueryDef<TArgs, TData>;
}

export type QueryDataOf<Q> = Q extends QueryFactory<any, infer TData>
  ? TData
  : Q extends BoundQuery<any, infer TData>
    ? TData
    : never;

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(",")}}`;
}

export function queryKey(name: string, args: unknown): string {
  return `${name}:${stableSerialize(args)}`;
}

export function defineSqlQuery<TArgs, TData>(def: QueryDef<TArgs, TData>): QueryFactory<TArgs, TData> {
  const factory = ((rawArgs: TArgs): BoundQuery<TArgs, TData> => {
    const args = def.parseArgs(rawArgs);
    return {
      def,
      args,
      key: queryKey(def.name, args),
    };
  }) as QueryFactory<TArgs, TData>;
  Object.defineProperty(factory, "def", { value: def, enumerable: true });
  return factory;
}

export interface EncodedRemoteHead {
  dataB64: string;
  etag: string;
}

export interface MutateResponsePayload {
  ok: true;
  heads: {
    public?: EncodedRemoteHead;
    private?: EncodedRemoteHead;
  };
  invalidatedTables: string[];
}

export interface DehydratedSeed {
  readonly __mvccSeed: true;
  readonly entries: Record<string, unknown>;
}

export function isDehydratedSeed(value: unknown): value is DehydratedSeed {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __mvccSeed?: unknown }).__mvccSeed === true &&
    typeof (value as { entries?: unknown }).entries === "object"
  );
}

export type QueryStatus = "loading" | "complete";

export interface QueryMeta {
  status: QueryStatus;
  error: Error | null;
}

// Worker RPC message types
export type WorkerRequest =
  | { id: number; type: "init"; admin: boolean; userKey: string; origin: string }
  | { id: number; type: "query"; sql: string; params: readonly SqlValue[] }
  | { id: number; type: "execLocal"; statements: Array<{ sql: string; params?: readonly SqlValue[] }> }
  | { id: number; type: "sync"; schemas: Array<"main" | "priv"> }
  | {
      id: number;
      type: "applyRemoteHeads";
      heads: Array<{ schema: "main" | "priv"; data: Uint8Array; etag: string }>;
    }
  | { id: number; type: "clearPrivateCache" };

export type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string };
