// React provider and hooks for sqlite-mvcc queries.
// Hydrates seamlessly from TanStack Router SSR loader seeds, then swaps to the live Web Worker
// and re-runs queries whenever subscribed tables invalidate.

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useMatches } from "@tanstack/react-router";

import { bootClient, type BrowserDbClient } from "./client.ts";
import { isDehydratedSeed, type BoundQuery, type QueryFactory, type QueryMeta } from "./types.ts";

interface DbContextValue {
  client: BrowserDbClient | null;
  ssrSeeds: Record<string, unknown>;
}

const DbContext = createContext<DbContextValue>({ client: null, ssrSeeds: {} });

export function DbProvider({ children }: { children: ReactNode }) {
  const matches = useMatches();
  const [client, setClient] = useState<BrowserDbClient | null>(null);

  const ssrSeeds = useMemo(() => {
    const merged: Record<string, unknown> = {};
    for (const match of matches) {
      const data = match.loaderData;
      if (isDehydratedSeed(data)) {
        Object.assign(merged, data.entries);
      } else if (typeof data === "object" && data !== null && isDehydratedSeed((data as Record<string, unknown>).seed)) {
        Object.assign(merged, ((data as Record<string, unknown>).seed as { entries: Record<string, unknown> }).entries);
      }
    }
    return merged;
  }, [matches]);

  useEffect(() => {
    let alive = true;
    void bootClient().then((ready) => {
      if (!alive) return;
      // Non-admin SSR seeds match the live public DB exactly; admins re-query with `priv` attached
      // while still painting the SSR seed synchronously until the merged query resolves.
      if (!ready.admin) ready.seedFromSsr(ssrSeeds);
      setClient(ready);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (client && !client.admin && Object.keys(ssrSeeds).length > 0) {
      client.seedFromSsr(ssrSeeds);
    }
  }, [client, ssrSeeds]);

  const value = useMemo<DbContextValue>(() => ({ client, ssrSeeds }), [client, ssrSeeds]);
  return <DbContext.Provider value={value}>{children}</DbContext.Provider>;
}

export function useDbClient(): BrowserDbClient | null {
  return useContext(DbContext).client;
}

/** Read a preloaded SSR seed synchronously without triggering a browser Web Worker query. */
export function useSsrSeed<TArgs, TData>(
  factory: QueryFactory<TArgs, TData>,
  args: TArgs,
): { hasSeed: boolean; data: TData } {
  const { ssrSeeds } = useContext(DbContext);
  const bound: BoundQuery<TArgs, TData> = useMemo(
    () => factory(args),
    [factory, JSON.stringify(args)],
  );
  const hasSeed = Object.prototype.hasOwnProperty.call(ssrSeeds, bound.key);
  return {
    hasSeed,
    data: hasSeed ? (ssrSeeds[bound.key] as TData) : bound.def.empty,
  };
}

/**
 * Subscribe a React component to a typed SQL query factory (`postsQuery`, `thoughtQuery`, etc.).
 * Returns `[data, { status, error }]` matching the previous `useRoot` ergonomics:
 *   - On SSR & initial hydration: returns the preloaded SSR seed synchronously (`status: "complete"`).
 *   - Once the browser Web Worker is ready: runs locally against `sqlite-mvcc` and re-runs whenever
 *     any table in `query.def.tables` invalidates (post-mutation or remote head sync).
 */
export function useSqlQuery<TArgs, TData>(
  factory: QueryFactory<TArgs, TData>,
  args: TArgs,
): [TData, QueryMeta] {
  const { client, ssrSeeds } = useContext(DbContext);
  const bound: BoundQuery<TArgs, TData> = useMemo(
    () => factory(args),
    // Re-bind when serialized args change.
    [factory, JSON.stringify(args)],
  );

  const hasSeed = Object.prototype.hasOwnProperty.call(ssrSeeds, bound.key);
  const cached = client ? client.getCached<TData>(bound.key, bound.def.tables) : { hit: false as const };

  const initialData: TData = cached.hit
    ? cached.data
    : hasSeed
      ? (ssrSeeds[bound.key] as TData)
      : bound.def.empty;
  const initialStatus: "loading" | "complete" = cached.hit || hasSeed ? "complete" : "loading";

  const [state, setState] = useState<{
    key: string;
    data: TData;
    status: "loading" | "complete";
    error: Error | null;
  }>({
    key: bound.key,
    data: initialData,
    status: initialStatus,
    error: null,
  });

  // Synchronously surface seed or warm cache when `bound.key` changes so there's zero flash.
  const activeState =
    state.key === bound.key
      ? state
      : {
          key: bound.key,
          data: initialData,
          status: initialStatus,
          error: null,
        };

  const versionRef = useRef(0);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!client) return;
    return client.subscribe(bound.def.tables, () => {
      setTick((t) => t + 1);
    });
  }, [client, bound.def.tables.join(",")]);

  useEffect(() => {
    if (!client) return;
    const reqId = ++versionRef.current;
    let cancelled = false;

    void client
      .runQuery(bound)
      .then((data) => {
        if (cancelled || reqId !== versionRef.current) return;
        setState({ key: bound.key, data, status: "complete", error: null });
      })
      .catch((err) => {
        if (cancelled || reqId !== versionRef.current) return;
        const error = err instanceof Error ? err : new Error(String(err));
        console.error(`[db] query "${bound.def.name}" failed:`, error.message);
        setState((prev) => ({
          key: bound.key,
          data: prev.key === bound.key ? prev.data : bound.def.empty,
          status: "complete",
          error,
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [client, bound.key, tick]);

  return [activeState.data, { status: activeState.status, error: activeState.error }];
}
