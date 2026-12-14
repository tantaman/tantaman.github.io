// Server-only endpoints for the paste app. Raw, full-bleed, and JSX/TSX module reads resolve
// directly from the warm server `sqlite-mvcc` handle across `main` (shared) and `priv` (unlisted
// capability URLs).

import { transform } from "sucrase";

import { pasteJsxDocument } from "../src/lib/paste-runner.ts";
import { withServerRead } from "./db/server-db.ts";
import { httpErrorOf } from "./mutations.ts";

interface PasteReadRow {
  id: string;
  body: string;
  language: string;
  contentRevision: string;
  shared: number;
}

async function readPaste(id: string): Promise<PasteReadRow | null> {
  return withServerRead(
    async (db) => {
      for (const schema of ["main", "priv"] as const) {
        const meta = await db.queryOne<Omit<PasteReadRow, "body">>(
          `SELECT id, language, contentRevision, shared
           FROM ${schema}.paste
           WHERE id = ?
           LIMIT 1`,
          [id],
        );
        if (!meta) continue;
        const bodyRow = await db.queryOne<{ body: string }>(
          `SELECT body FROM ${schema}.pasteBody WHERE id = ? LIMIT 1`,
          [id],
        );
        if (!bodyRow) continue;
        return { ...meta, body: bodyRow.body };
      }
      return null;
    },
    { includePrivate: true },
  );
}

function pasteCacheControl(paste: PasteReadRow): string {
  return paste.shared === 1
    ? "public, max-age=0, must-revalidate"
    : "private, no-store";
}

function rewriteBareImports(code: string): string {
  return code.replace(
    /((?:import|export)\s[^'"]*?from\s+['"])([^'".\/][^'"]*?)(['"])/g,
    (match, before: string, specifier: string, after: string) => {
      if (specifier.startsWith("http://") || specifier.startsWith("https://")) return match;
      return `${before}https://esm.sh/${specifier}${after}`;
    },
  );
}

function compilePasteModule(source: string, language: "jsx" | "tsx"): string {
  const transforms: Array<"jsx" | "typescript"> = language === "tsx" ? ["jsx", "typescript"] : ["jsx"];
  const { code } = transform(source, {
    transforms,
    jsxRuntime: "automatic",
    jsxImportSource: "https://esm.sh/react",
    production: true,
  });
  return rewriteBareImports(code);
}

export async function handlePasteRaw(_request: Request, id: string): Promise<Response> {
  try {
    const paste = await readPaste(id);
    if (!paste) return new Response("Not found", { status: 404 });
    return new Response(paste.body, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": pasteCacheControl(paste),
      },
    });
  } catch (error) {
    const { status, message } = httpErrorOf(error);
    return new Response(message, { status });
  }
}

/** A shareable artifact document, served directly so no application chrome or styles surround it. */
export async function handlePasteFull(_request: Request, id: string): Promise<Response> {
  try {
    const paste = await readPaste(id);
    if (!paste || !["html", "jsx", "tsx"].includes(paste.language)) {
      return new Response("Not found", { status: 404 });
    }
    const document = paste.language === "html"
      ? paste.body
      : pasteJsxDocument(paste.id, paste.contentRevision);
    return new Response(document, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": pasteCacheControl(paste),
      },
    });
  } catch (error) {
    const { status, message } = httpErrorOf(error);
    return new Response(message, { status });
  }
}

export async function handlePasteModule(_request: Request, id: string): Promise<Response> {
  try {
    const paste = await readPaste(id);
    if (!paste || (paste.language !== "jsx" && paste.language !== "tsx")) {
      return new Response("Not found", { status: 404 });
    }
    let module: string;
    try {
      module = compilePasteModule(paste.body, paste.language);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Compilation failed.";
      module = `throw new Error(${JSON.stringify(`Compile error: ${message}`)});`;
    }
    return new Response(module, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": pasteCacheControl(paste),
      },
    });
  } catch (error) {
    const { status, message } = httpErrorOf(error);
    return new Response(`throw new Error(${JSON.stringify(message)});`, {
      status,
      headers: { "Content-Type": "application/javascript; charset=utf-8" },
    });
  }
}
