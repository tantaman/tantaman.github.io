#!/usr/bin/env node
// Build & copy `sqlite_mvcc_lib.wasm` from the sibling `../../lang-maker-3` checkout into
// `src/db/wasm/sqlite_mvcc_lib.wasm` (gitignored). The expected `lang-maker-3` commit SHA is
// tracked in `src/db/wasm/VERSION`.
//
// Usage:
//   node scripts/sync-wasm.mjs          # build (if changed) & copy into src/db/wasm/
//   node scripts/sync-wasm.mjs --pin    # also record current lang-maker-3 HEAD into src/db/wasm/VERSION

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LANG_MAKER_DIR = resolve(ROOT, process.env.SQLITE_MVCC_DIR || "../../lang-maker-3");
const SRC_WASM = resolve(LANG_MAKER_DIR, "build/wasm/sqlite_mvcc_lib.wasm");
const DST_WASM = resolve(ROOT, "src/db/wasm/sqlite_mvcc_lib.wasm");
const VERSION_FILE = resolve(ROOT, "src/db/wasm/VERSION");
const pin = process.argv.includes("--pin");

function readPinnedSha() {
  return existsSync(VERSION_FILE) ? readFileSync(VERSION_FILE, "utf8").trim() : "";
}

function langMakerHeadSha() {
  try {
    return execFileSync("git", ["-C", LANG_MAKER_DIR, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

if (existsSync(resolve(LANG_MAKER_DIR, "Makefile"))) {
  execFileSync("make", ["-C", LANG_MAKER_DIR, "wasm-lib"], { stdio: "inherit" });
  if (!existsSync(SRC_WASM)) {
    throw new Error(`Expected built WASM at ${SRC_WASM}`);
  }
  mkdirSync(dirname(DST_WASM), { recursive: true });
  const needsCopy =
    !existsSync(DST_WASM) ||
    statSync(SRC_WASM).mtimeMs > statSync(DST_WASM).mtimeMs ||
    statSync(SRC_WASM).size !== statSync(DST_WASM).size;
  if (needsCopy) {
    copyFileSync(SRC_WASM, DST_WASM);
    console.log(`[sync-wasm] copied ${SRC_WASM} -> ${DST_WASM} (${statSync(DST_WASM).size} bytes)`);
  }

  const head = langMakerHeadSha();
  const pinned = readPinnedSha();
  if (pin && head) {
    writeFileSync(VERSION_FILE, `${head}\n`);
    console.log(`[sync-wasm] pinned src/db/wasm/VERSION -> ${head}`);
  } else if (head && pinned && head !== pinned) {
    console.warn(
      `[sync-wasm] note: lang-maker-3 HEAD (${head.slice(0, 10)}) differs from src/db/wasm/VERSION (${pinned.slice(0, 10)}). Run \`pnpm sync:wasm\` to update VERSION.`,
    );
  }
} else if (existsSync(DST_WASM)) {
  console.log(`[sync-wasm] using existing ${DST_WASM} (no sibling lang-maker-3 checkout found)`);
} else {
  const pinned = readPinnedSha() || "(unpinned)";
  console.error(
    `[sync-wasm] missing ${DST_WASM} and no lang-maker-3 checkout at ${LANG_MAKER_DIR} (expected SHA: ${pinned}).\n` +
      `Set SQLITE_MVCC_DIR=/path/to/lang-maker-3 and re-run \`pnpm sync:wasm\`.`,
  );
  process.exit(1);
}
