// Dedicated Web Worker hosting `sqlite_mvcc_lib.wasm` in the browser.
// Opens:
//   - `s3://public` as `main` (always)
//   - `s3://private` as `priv` (when `admin === true`)
//   - `/explore-<userKey>.db` as `local_explore` (OPFS SyncAccessHandle / IndexedDB fallback)
//
// All RPC messages are serialized through a single promise queue so concurrent React components
// never interleave SQL statements on the WASM handle.

import wasmUrl from "./wasm/sqlite_mvcc_lib.wasm?url";
import exploreSchemaSql from "../../schema/explore-local.sql?raw";
import { BrowserR2Adapter } from "./browser-r2-adapter.ts";
import { MvccDatabase } from "./mvcc-driver.ts";
import { createBrowserLocalVfs } from "./opfs-vfs.ts";
import type { WorkerRequest, WorkerResponse } from "./types.ts";

let wasmModulePromise: Promise<WebAssembly.Module> | null = null;
let db: MvccDatabase | null = null;
let adapter: BrowserR2Adapter | null = null;
let chain: Promise<void> = Promise.resolve();

async function loadWasmModule(origin: string): Promise<WebAssembly.Module> {
  if (!wasmModulePromise) {
    wasmModulePromise = (async () => {
      const resolvedUrl = new URL(wasmUrl, origin || self.location.origin).toString();
      const res = await fetch(resolvedUrl);
      if (!res.ok) throw new Error(`Failed to fetch WASM (${res.status}): ${resolvedUrl}`);
      if (typeof WebAssembly.compileStreaming === "function") {
        try {
          return await WebAssembly.compileStreaming(res.clone());
        } catch {
          // Fall back if server omitted application/wasm MIME type.
        }
      }
      return WebAssembly.compile(await res.arrayBuffer());
    })();
  }
  return wasmModulePromise;
}

async function handleMessage(msg: WorkerRequest): Promise<unknown> {
  switch (msg.type) {
    case "init": {
      if (db) {
        try {
          db.close();
        } catch {}
        db = null;
      }
      const safeUser = msg.userKey.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
      const localPath = `/explore-v6-${safeUser}.db`;
      const [wasmModule, vfs] = await Promise.all([
        loadWasmModule(msg.origin),
        createBrowserLocalVfs(localPath),
      ]);
      adapter = new BrowserR2Adapter(msg.origin);
      const instance = new MvccDatabase({
        wasmModule,
        adapter,
        vfs,
        allowRemoteWrites: false,
        maxCachedChunks: 256, // 16 MiB RAM cache on top of persistent Cache API
        maxConcurrency: 8,
      });
      await instance.open("s3://public");
      if (msg.admin) {
        await instance.attach("s3://private", "priv");
      }
      try {
        await instance.attach(localPath, "local_explore");
      } catch {
        // Recover cleanly if a local OPFS/IDB file was written by an incompatible format version.
        const fd = vfs.open(localPath, false);
        if (fd >= 0) {
          vfs.truncate(fd, 0n);
          vfs.sync(fd);
          vfs.close(fd);
        }
        await instance.attach(localPath, "local_explore");
      }
      await instance.execScript(exploreSchemaSql);
      db = instance;
      return { admin: msg.admin, ready: true };
    }

    case "query": {
      if (!db) throw new Error("Database worker is not initialized");
      return db.query(msg.sql, msg.params);
    }

    case "execLocal": {
      if (!db) throw new Error("Database worker is not initialized");
      await db.exec("BEGIN");
      try {
        for (const stmt of msg.statements) {
          await db.exec(stmt.sql, stmt.params ?? []);
        }
        await db.exec("COMMIT");
      } catch (err) {
        try {
          await db.exec("ROLLBACK");
        } catch {}
        throw err;
      }
      return { ok: true };
    }

    case "sync": {
      if (!db) return { changed: false };
      let changed = false;
      for (const schema of msg.schemas) {
        if (db.hasSchema(schema)) {
          if (await db.syncRemote(schema)) changed = true;
        }
      }
      return { changed };
    }

    case "applyRemoteHeads": {
      if (!db) return { changed: false };
      let changed = false;
      for (const h of msg.heads) {
        if (db.hasSchema(h.schema)) {
          if (await db.applyRemoteHead(h.schema, h.data, h.etag)) changed = true;
          if (adapter) {
            const uri = h.schema === "priv" ? "s3://private" : "s3://public";
            void adapter.saveCachedHead(uri, h.data, h.etag);
          }
        }
      }
      return { changed };
    }

    case "clearPrivateCache": {
      if (adapter) await adapter.clearPrivateCache();
      return { ok: true };
    }
  }
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  chain = chain.then(async () => {
    try {
      const data = await handleMessage(msg);
      const reply: WorkerResponse = { id: msg.id, ok: true, data };
      self.postMessage(reply);
    } catch (err) {
      const reply: WorkerResponse = {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(reply);
    }
  });
};
