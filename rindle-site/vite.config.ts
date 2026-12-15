import { resolve } from "node:path";

import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// The Cloudflare runtime is opt-in so `pnpm dev` runs straight on Node against `.mvcc-r2/` with
// zero external daemon. The deploy/preview scripts set CF=1 and bundle for workerd with native
// R2 (`PUBLIC_DB_BUCKET`, `PRIVATE_DB_BUCKET`, `ATTACHMENTS_BUCKET`) and D1 bindings.
const CF = process.env.CF === "1";

const SERVER_ENV = [
  "MVCC_R2_DIR",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_SECRET",
  "TANTAMAN_OWNER_EMAIL",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "AUTH_TRUSTED_ORIGINS",
  "AUTH_DB_PATH",
  "MAPBOX_TOKEN",
  "TMDB_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
];

const serverWasmTarget = CF
  ? resolve(process.cwd(), "src/db/wasm/sqlite_mvcc_lib.wasm")
  : resolve(process.cwd(), "server/db/wasm-node.ts");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  for (const key of SERVER_ENV) {
    if (env[key] && !process.env[key]) process.env[key] = env[key];
  }

  return {
    build: { target: "es2022" },
    worker: { format: "es" },
    resolve: {
      alias: [
        { find: /^#mvcc-wasm-server$/, replacement: serverWasmTarget },
      ],
    },
    plugins: [
      ...(CF ? [cloudflare({ viteEnvironment: { name: "ssr" } })] : []),
      tanstackStart(),
      react(),
    ],
  };
});
