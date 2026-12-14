import { ulid } from "ulid";
import { handleAttachment, handleAttachmentUpload } from "./attachment-http.ts";
import { withServerRead } from "./db/server-db.ts";
import { httpErrorOf, runAuthoritativeMutation } from "./mutations.ts";
import { resolveSessionIdentity } from "./session.ts";

/** Resolve the logical filename on every request; replacements never retain an immutable cache. */
export async function handlePasteFile(request: Request, pasteId: string, fileName: string): Promise<Response> {
  try {
    const row = await withServerRead(
      async (db) => {
        const pub = await db.queryOne<{ storageKey: string }>(
          `SELECT a.storageKey
           FROM main.pasteAttachment a
           JOIN main.paste p ON p.id = a.pasteId
           WHERE a.pasteId = ? AND a.fileName = ?
           ORDER BY a.createdAt DESC, a.id DESC
           LIMIT 1`,
          [pasteId, fileName],
        );
        if (pub) return pub;
        return db.queryOne<{ storageKey: string }>(
          `SELECT a.storageKey
           FROM priv.pasteAttachment a
           JOIN priv.paste p ON p.id = a.pasteId
           WHERE a.pasteId = ? AND a.fileName = ?
           ORDER BY a.createdAt DESC, a.id DESC
           LIMIT 1`,
          [pasteId, fileName],
        );
      },
      { includePrivate: true },
    );
    const key = row?.storageKey;
    if (typeof key !== "string") return new Response("Not found", { status: 404 });
    const url = new URL(request.url);
    const download = url.searchParams.has("download");
    url.pathname = `/api/attachments/${key.split("/").map(encodeURIComponent).join("/")}`;
    url.search = download ? "" : "?preview=1";
    const response = await handleAttachment(new Request(url, { method: request.method, headers: request.headers }));
    const headers = new Headers(response.headers);
    if (response.ok && !headers.get("Cache-Control")?.includes("private")) headers.set("Cache-Control", "public, max-age=0, must-revalidate");
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    const { status, message } = httpErrorOf(error);
    return new Response(message, { status });
  }
}

async function mutateFile(request: Request, name: string, args: unknown): Promise<Response> {
  const user = await resolveSessionIdentity(request);
  if (user?.role !== "admin") return new Response("Forbidden", { status: 403 });
  const origin = request.headers.get("Origin");
  if (origin !== new URL(request.url).origin) return new Response("Forbidden", { status: 403 });
  try {
    const payload = await runAuthoritativeMutation(name, args, user);
    return Response.json(payload);
  } catch (error) {
    const { status, message } = httpErrorOf(error);
    return Response.json({ error: message }, { status: status >= 400 && status < 500 ? status : 400 });
  }
}

export async function handlePasteFileDelete(request: Request, pasteId: string, fileName: string): Promise<Response> {
  try { return await mutateFile(request, "removePasteAttachment", { pasteId, fileName }); }
  catch (error) {
    const { status, message } = httpErrorOf(error);
    return new Response(message, { status });
  }
}

/** A raw file body uses the same streaming transport as /api/attachments. */
export async function handlePasteFileUpload(request: Request, pasteId: string): Promise<Response> {
  try {
    const id = ulid();
    const headers = new Headers(request.headers);
    headers.set("X-Attachment-Id", id);
    const response = await handleAttachmentUpload(new Request(request.url, {
      method: request.method, headers, body: request.body, duplex: "half",
    } as RequestInit));
    if (!response.ok) return response;
    const attachment = await response.json() as { storageKey: string; mediaType: string; fileName: string };
    const input = {
      ...attachment, id, size: Number(headers.get("X-File-Size") ?? headers.get("Content-Length")),
      createdAt: Date.now(), position: 0,
    };
    const result = await mutateFile(request, "addPasteAttachments", { pasteId, attachments: [input] });
    return result.ok ? Response.json({ attachments: [input] }, { status: 201 }) : result;
  } catch (error) {
    const { status, message } = httpErrorOf(error);
    return new Response(message, { status });
  }
}
