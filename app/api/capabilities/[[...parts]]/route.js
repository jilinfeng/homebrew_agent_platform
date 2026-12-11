import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { json, requestJson, requireManager, workbenchHandler } from "../../../../src/workbench/http.js";
import { importSkill, listSkills, skillAttachment, toggleSkill } from "../../../../src/capabilities/skills.js";
import { deleteMemory, listMemories, saveMemory } from "../../../../src/capabilities/memory.js";
import { checkContext7, configureContext7, context7Settings } from "../../../../src/capabilities/mcp.js";
import { scriptSettings } from "../../../../src/capabilities/scripts.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  if (parts.length === 0) return json({ skills: await listSkills(workspaceId), scripts: await scriptSettings() });
  const [resource, id, action] = parts;
  if (parts.length === 1 && resource === "memory") return json(await listMemories(workspaceId));
  if (parts.length === 1 && resource === "context7") return json(await context7Settings(workspaceId));
  if (parts.length === 3 && resource === "skills" && uuid.test(id) && action === "attachment") {
    const path = new URL(request.url).searchParams.get("path");
    const data = await skillAttachment(workspaceId, id, path);
    return new Response(data, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1))}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  throw new RequestError("notFound", 404);
}, { resource: ({ parts = [] }) => parts.length === 3 && parts[0] === "skills" && parts[2] === "attachment"
  ? ["skill", parts[1]] : undefined });

export const POST = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  if (["skills", "context7"].includes(parts[0])) requireManager();
  if (parts.length === 1 && parts[0] === "skills") return json(await importSkill(workspaceId, await requestJson(request, 400000)), 201);
  if (parts.length === 1 && parts[0] === "memory") return json(await saveMemory(workspaceId, null, await requestJson(request, 10000)), 201);
  if (parts.length === 2 && parts[0] === "context7" && parts[1] === "check") return json(await checkContext7(workspaceId));
  throw new RequestError("notFound", 404);
}, { mutation: true });

export const PATCH = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  const [resource, id] = parts;
  if (["skills", "context7"].includes(resource)) requireManager();
  if (parts.length === 2 && resource === "skills") {
    await toggleSkill(workspaceId, id, (await requestJson(request, 200))?.enabled);
    return json({ ok: true });
  }
  if (parts.length === 2 && resource === "memory" && uuid.test(id)) return json(await saveMemory(workspaceId, id, await requestJson(request, 10000)));
  if (parts.length === 1 && resource === "context7") return json(await configureContext7(workspaceId, await requestJson(request, 2000)));
  throw new RequestError("notFound", 404);
}, { mutation: true });

export const DELETE = workbenchHandler(async (_request, workspaceId, { parts = [] }) => {
  if (parts.length === 2 && parts[0] === "memory" && uuid.test(parts[1])) {
    await deleteMemory(workspaceId, parts[1]);
    return json({ ok: true });
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
