// Node.js fallback for `mvcc-wasm-server` (used in `pnpm dev`, tests, and migration scripts).
// On Cloudflare Workers (`CF=1`), `vite.config.ts` aliases `mvcc-wasm-server` straight to
// `src/db/wasm/sqlite_mvcc_lib.wasm` so workerd supplies a pre-compiled `WebAssembly.Module`.

import fs from "node:fs";
import path from "node:path";

const wasmPath = path.resolve(process.cwd(), "src/db/wasm/sqlite_mvcc_lib.wasm");
const wasmModule = new WebAssembly.Module(fs.readFileSync(wasmPath));

export default wasmModule;
