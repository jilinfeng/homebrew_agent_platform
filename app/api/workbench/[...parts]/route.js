import { createHash } from "node:crypto";
import { imageFileName } from "../../../../src/workbench/chat/image-limits.js";
import { readChatImage } from "../../../../src/workbench/chat/images.js";
import { decideApproval } from "../../../../src/workbench/chat/approval.js";
import { cancelRun, chatHistory, recentChats } from "../../../../src/workbench/chat/chats.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { downloadWorkspaceFile, listFiles, saveWorkspaceFile, workspaceUploadBytes } from "../../../../src/workbench/workspaces/files.js";
import { artifactCatalog, artifactResponse, getArtifact } from "../../../../src/workbench/artifacts/artifacts.js";
import { json, readRequestBody, requestJson, streamEvents, workbenchHandler } from "../../../../src/workbench/http.js";

export const runtime = "nodejs";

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
  if (resource === "chat-images" && parts.length === 2 && uuid.test(id)) {
    return readChatImage(workspaceId, id, new URL(request.url).searchParams.has("thumbnail"));
  }
  if (resource === "artifacts" && parts.length === 1) {
    const query = new URL(request.url).searchParams;
    const project = query.get("project");
    const name = query.get("q")?.trim() ?? "";
    if (project !== null && !uuid.test(project)) throw new RequestError("notFound", 404);
    if (name.length > 120 || name.includes("\0")) throw new RequestError("invalidArtifactRequest", 400);
    return json(await artifactCatalog(workspaceId, project, !project || query.has("inputs"), name));
  }
  if (resource === "artifacts" && uuid.test(id || "")) {
    if (parts.length === 2) {
      const artifact = await getArtifact(workspaceId, id);
      return json({ id: artifact.id, name: artifact.name, format: artifact.format, size: artifact.size, sha256: artifact.sha256,
        projectId: artifact.project_id, runId: artifact.source_run_id, runTitle: artifact.run_title,
        sourcePath: artifact.source_path, createdAt: artifact.created_at });
    }
    if (parts.length === 3 && ["preview", "download"].includes(action)) {
      return artifactResponse(await getArtifact(workspaceId, id), action);
    }
  }
  if (resource === "files" && parts.length === 1) {
    const params = new URL(request.url).searchParams;
    const name = params.get("name");
    if (name === null) return json(await listFiles(workspaceId, { uploads: !params.has("text") }));
    const bytes = await downloadWorkspaceFile(workspaceId, name);
    return new Response(bytes, {
      headers: {
        "Content-Type": "application/octet-stream",
        ...(imageFileName(name) && { "X-Image-SHA256": createHash("sha256").update(bytes).digest("hex") }),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name.split("/").at(-1))}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  }
  throw new RequestError("notFound", 404);
});

export const POST = workbenchHandler(async (request, workspaceId, { parts }) => {
  const [resource, id, action] = parts;
  if (resource === "runs" && parts.length === 3 && uuid.test(id) && action === "approval") {
    await decideApproval(id, await requestJson(request, 512));
    return json({ ok: true });
  }
  if (resource === "runs" && parts.length === 3 && uuid.test(id) && action === "cancel") {
    await cancelRun(workspaceId, id);
    return json({ ok: true });
  }
  if (resource === "files" && parts.length === 1) {
    if (request.headers.get("content-type") === "application/octet-stream") {
      const name = new URL(request.url).searchParams.get("name");
      await saveWorkspaceFile(workspaceId, name, await readRequestBody(request, workspaceUploadBytes));
    } else {
      const input = await requestJson(request, 430000);
      await saveWorkspaceFile(workspaceId, input?.name, input?.content);
    }
    return json({ ok: true });
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
