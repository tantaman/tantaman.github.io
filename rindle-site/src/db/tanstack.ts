// TanStack Router integration for sqlite-mvcc: drop-in replacement for `rindle-tanstack.ts`.
// Routes declare their data intent with `db.loader({ query, ssr, until })`:
//   - On the server (SSR): preloads `query` + `ssr` against the warm server `MvccDatabase` and
//     embeds a `DehydratedSeed` in the HTML.
//   - On the client: boots the Web Worker and warms `query` (never blocking on `ssr`-only queries).

import { bootClient } from "./client.ts";
import { DbProvider } from "./react.tsx";
import type { BoundQuery, DehydratedSeed } from "./types.ts";

export interface DbLoaderContext {
  params: Record<string, string>;
  location?: { href: string; pathname: string; search: Record<string, unknown> };
  deps?: any;
}

type QueryInput = BoundQuery<any, any> | readonly BoundQuery<any, any>[];

export interface DbLoaderOptions<Context extends DbLoaderContext = DbLoaderContext> {
  query?: (ctx: Context) => QueryInput;
  /** Additional queries to include in SSR first paint without gating client navigation. */
  ssr?: (ctx: Context) => QueryInput;
  /** Kept for compatibility with route declarations (`"present"` | `"complete"`). */
  until?: "present" | "complete";
}

function toArray(input: QueryInput | undefined): readonly BoundQuery<any, any>[] {
  if (!input) return [];
  return Array.isArray(input) ? input : [input as BoundQuery<any, any>];
}

function loader<Context extends DbLoaderContext = DbLoaderContext>(
  options: DbLoaderOptions<Context>,
) {
  return async (context: Context): Promise<DehydratedSeed> => {
    if (import.meta.env.SSR) {
      const queries = [...toArray(options.query?.(context)), ...toArray(options.ssr?.(context))];
      if (queries.length === 0) return { __mvccSeed: true, entries: {} };
      const { preloadQueries } = await import("../ssr.ts");
      return preloadQueries(queries);
    }

    const queries = toArray(options.query?.(context));
    if (queries.length === 0) {
      return { __mvccSeed: true, entries: {} };
    }

    const client = await bootClient();
    if (options.until === "complete") {
      await client.ensure(queries);
    } else {
      const allWarm = queries.every((q) => client.getCached(q.key, q.def.tables).hit);
      if (!allWarm) {
        await client.ensure(queries);
      }
    }
    return { __mvccSeed: true, entries: {} };
  };
}

export const db = {
  Provider: DbProvider,
  loader,
};
