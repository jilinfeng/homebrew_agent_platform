import { decideApproval } from "../../../../src/workbench/chat/approval.js";
import { cancelRun, chatHistory, importPreviewChat, recentChats } from "../../../../src/workbench/chat/chats.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { listFiles, readWorkspaceFile, saveWorkspaceFile } from "../../../../src/workbench/workspaces/files.js";
import { artifactResponse, getArtifact } from "../../../../src/workbench/artifacts/artifacts.js";
import { databaseScope } from "../../../../src/database/client.js";
import { json, requestJson, streamEvents, workbenchHandler } from "../../../../src/workbench/http.js";

export const runtime = "nodejs";

function linkedResource({ parts }) {
  const [resource, id, action] = parts;
  if (resource === "chats" && parts.length === 2) return ["chat", id];
  if (resource === "artifacts" && id) return ["artifact", id];
  if (resource === "runs" && action === "events") return ["run", id];
}

export const GET = workbenchHandler(async (request, workspaceId, { parts }) => {
  const [resource, id, action] = parts;
  if (resource === "chats" && parts.length === 1) {
    const query = new URL(request.url).searchParams.get("q")?.trim() || "";
    if (query.length > 200) throw new RequestError("invalidMessage", 400);
    return json(await recentChats(workspaceId, query));
  }
  if (resource === "chats" && parts.length === 2 && uuid.test(id)) {
    return json({ ...await chatHistory(workspaceId, id), workspaceId });
  }
  if (resource === "runs" && parts.length === 3 && uuid.test(id) && action === "events") {
    return streamEvents(request, workspaceId, id);
  }
  if (resource === "artifacts" && uuid.test(id || "")) {
    if (parts.length === 2) {
      const { id: artifactId, name, format, size } = await getArtifact(workspaceId, id);
      return json({ id: artifactId, name, format, size });
    }
    if (parts.length === 3 && ["preview", "download"].includes(action)) {
      return artifactResponse(await getArtifact(workspaceId, id), action);
    }
  }
  if (resource === "files" && parts.length === 1) {
    const name = new URL(request.url).searchParams.get("name");
    if (name === null) return json(await listFiles(workspaceId));
    const text = await readWorkspaceFile(workspaceId, name);
    return new Response(text, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  }
  throw new RequestError("notFound", 404);
}, { resource: linkedResource });

export const POST = workbenchHandler(async (request, workspaceId, { parts }) => {
  const [resource, id, action] = parts;
  if (resource === "chats" && id === "import" && parts.length === 2) {
    const { personal, role } = databaseScope();
    if (!personal || role !== "owner") throw new RequestError("forbidden", 403);
    await importPreviewChat(workspaceId, await requestJson(request, 2600000));
    return json({ ok: true });
  }
  if (resource === "runs" && parts.length === 3 && uuid.test(id) && action === "approval") {
    await decideApproval(id, await requestJson(request, 512));
    return json({ ok: true });
  }
  if (resource === "runs" && parts.length === 3 && uuid.test(id) && action === "cancel") {
    await cancelRun(workspaceId, id);
    return json({ ok: true });
  }
  if (resource === "files" && parts.length === 1) {
    const input = await requestJson(request, 430000);
    await saveWorkspaceFile(workspaceId, input?.name, input?.content);
    return json({ ok: true });
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
