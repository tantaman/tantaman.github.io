// Server-side capability-URL endpoints for unlisted pastes (`GET /api/paste/:id`, `/diff`, `/comments`).
// Anyone holding an exact paste ID can read it, without exposing unlisted pastes in public R2 segments.

import {
  PASTE_COMMENTS_MAX_LIMIT,
  PASTE_COMMENTS_PAGE_SIZE,
  pasteCommentsQuery,
  pasteDiffQuery,
  pasteQuery,
} from "../src/components/Paste.queries.ts";
import type { SqlRunner } from "../src/db/types.ts";
import { withServerRead } from "./db/server-db.ts";
import { httpErrorOf } from "./mutations.ts";

function makeCapabilityRunner(db: Parameters<Parameters<typeof withServerRead>[0]>[0]): SqlRunner {
  return {
    query: (sql, args) => db.query(sql, args),
    queryOne: (sql, args) => db.queryOne(sql, args),
    admin: false,
    isBrowser: false,
    capabilityRead: true,
  };
}

export async function handleApiPasteDetail(id: string): Promise<Response> {
  try {
    const bound = pasteQuery(id);
    const row = await withServerRead(
      (db) => bound.def.run(makeCapabilityRunner(db), bound.args),
      { includePrivate: true },
    );
    if (!row) {
      return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json(row, {
      headers: {
        "Cache-Control": row.shared === 1 ? "public, max-age=0, must-revalidate" : "private, no-store",
      },
    });
  } catch (err) {
    const { status, message } = httpErrorOf(err);
    return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
  }
}

export async function handleApiPasteDiff(id: string): Promise<Response> {
  try {
    const bound = pasteDiffQuery(id);
    const row = await withServerRead(
      (db) => bound.def.run(makeCapabilityRunner(db), bound.args),
      { includePrivate: true },
    );
    if (!row) {
      return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json(row, {
      headers: {
        "Cache-Control": row.shared === 1 ? "public, max-age=0, must-revalidate" : "private, no-store",
      },
    });
  } catch (err) {
    const { status, message } = httpErrorOf(err);
    return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
  }
}

export async function handleApiPasteComments(request: Request, id: string): Promise<Response> {
  try {
    const rawLimit = Number(new URL(request.url).searchParams.get("limit") ?? PASTE_COMMENTS_PAGE_SIZE);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), PASTE_COMMENTS_PAGE_SIZE), PASTE_COMMENTS_MAX_LIMIT)
      : PASTE_COMMENTS_PAGE_SIZE;
    const bound = pasteCommentsQuery({ pasteId: id, limit });
    const rows = await withServerRead(
      (db) => bound.def.run(makeCapabilityRunner(db), bound.args),
      { includePrivate: true, fresh: true },
    );
    return Response.json(rows, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    const { status, message } = httpErrorOf(err);
    return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
