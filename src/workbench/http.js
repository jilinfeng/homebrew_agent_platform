import { setTimeout as delay } from "node:timers/promises";
import { authentication, workbenchOrigins } from "./auth.js";
import { activeStatuses, eventsPage } from "./chat/chats.js";
import { RequestError } from "./request.js";
import { InvalidFile } from "./workspaces/files.js";
import { database, databaseScope, withDatabaseScope } from "../database/client.js";

export function workbenchHandler(operation, { mutation = false } = {}) {
  return async (request, context) => {
    try {
      if (mutation) {
        const origin = request.headers.get("origin");
        if (origin && !workbenchOrigins().includes(origin)) throw new RequestError("badOrigin", 403);
      }
      const session = await authentication().api.getSession({ headers: request.headers });
      if (!session?.user) throw new RequestError("signedOut", 401);
      const params = await context?.params;
      const userId = session.user.id;
      const workspaceId = await withDatabaseScope({ userId }, async () => {
        const { rows: [{ id }] } = await database().query("SELECT workbench_scope.ensure_workspace() AS id");
        return id;
      });
      if (!workspaceId) throw new RequestError("signedOut", 401);
      return await withDatabaseScope({ userId, workspaceId }, () => operation(request, workspaceId, params));
    } catch (error) {
      if (error instanceof RequestError) return json({ error: error.message }, error.status);
      if (error.code === "42501") return json({ error: "forbidden" }, 403);
      if (error instanceof InvalidFile) return json({ error: error.message }, 400);
      if (error.code === "ELOOP") return json({ error: "fileForbidden" }, 400);
      if (error.code === "ENOENT") return json({ error: "notFound" }, 404);
      console.error("Workbench request failed", error.code || error.name);
      return json({ error: "unavailable" }, 503);
    }
  };
}

export function json(payload, status = 200) {
  return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

export async function requestJson(request, maxBytes = 100000) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    throw new RequestError("invalidFormat", 415);
  }
  const body = await readRequestBody(request, maxBytes);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new RequestError("invalidFormat", 400);
  }
}

export async function readRequestBody(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError("invalidFormat", 400);
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new RequestError("tooLarge", 413);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("invalidFormat", 400);
  } finally {
    reader.releaseLock();
  }
}

export async function streamEvents(request, workspaceId, id) {
  const initial = [new URL(request.url).searchParams.get("after"), request.headers.get("last-event-id")];
  if (initial.some((value) => value !== null && !/^\d{1,10}$/.test(value))) {
    throw new RequestError("invalidMessage", 400);
  }
  let cursor = Math.max(0, ...initial.map(Number));
  if (cursor > 2147483647) throw new RequestError("invalidMessage", 400);
  const scope = databaseScope();
  const loadPage = () => withDatabaseScope(scope, () => eventsPage(workspaceId, id, cursor));
  if (cursor > (await loadPage()).seq) throw new RequestError("invalidMessage", 400);

  const encoder = new TextEncoder();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, request.signal]);
  const deadline = Date.now() + 20000;
  let ping = 0;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        while (!signal.aborted) {
          const page = await loadPage();
          if (page.events.length > 0) {
            for (const { seq, payload } of page.events) {
              controller.enqueue(encoder.encode(`id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`));
              cursor = seq;
            }
            if (!activeStatuses.includes(page.status) && cursor >= page.seq) controller.close();
            return;
          }
          if (!activeStatuses.includes(page.status) || Date.now() >= deadline) break;
          if (Date.now() >= ping) {
            controller.enqueue(encoder.encode(": open\n\n"));
            ping = Date.now() + 7000;
            return;
          }
          await delay(300, undefined, { signal });
        }
        if (!stop.signal.aborted) controller.close();
      } catch {
        if (!stop.signal.aborted) controller.close();
      }
    },
    cancel() { stop.abort(); },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform, private",
      "X-Accel-Buffering": "no",
    },
  });
}
