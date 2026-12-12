import { adminSession } from "../../../../src/admin/auth.js";
import { memorySettings, updateMemorySettings } from "../../../../src/capabilities/memory-settings.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { json, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { importSkill, listSkills, skillAttachment, toggleSkill } from "../../../../src/capabilities/skills.js";
import { deleteMemory, listMemories, manageMemory, manageScope, saveMemory } from "../../../../src/capabilities/memory.js";
import { checkContext7, context7Settings } from "../../../../src/capabilities/mcp.js";
import { scriptSettings } from "../../../../src/capabilities/scripts.js";
import { runtimeConfig, workbenchModelOptions } from "../../../../src/config/runtime.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  if (parts.length === 0) {
    const config = await runtimeConfig();
    return json({ skills: await listSkills(workspaceId, config), scripts: await scriptSettings(), modelOptions: await workbenchModelOptions(config) });
  }
  const [resource, id, action] = parts;
  if (parts.length === 1 && resource === "memory-settings") return json(await memorySettings(workspaceId));
  if (parts.length === 1 && resource === "memory") return json(await listMemories(workspaceId, new URL(request.url).searchParams.get("projectId")));
  if (parts.length === 1 && resource === "context7") {
    const [connection, admin] = await Promise.all([context7Settings(workspaceId), adminSession(request.headers)]);
    return json({ ...connection, manageUrl: admin ? `/admin/configuration?workspace=${workspaceId}&tab=mcp` : null });
  }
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
});

export const POST = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  if (parts.length === 1 && parts[0] === "skills") return json(await importSkill(workspaceId, await requestJson(request, 400000)), 201);
  if (parts.length === 1 && parts[0] === "memory-scope") return json(await manageScope(workspaceId, await requestJson(request, 1000000)));
  if (parts.length === 1 && parts[0] === "memory") return json(await saveMemory(workspaceId, null, await requestJson(request, 100000)), 201);
  if (parts.length === 2 && parts[0] === "context7" && parts[1] === "check") {
    if (!(await context7Settings(workspaceId)).enabled) throw new RequestError("connectionDisabled", 409);
    return json(await checkContext7(workspaceId));
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });

export const PATCH = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  const [resource, id] = parts;
  if (parts.length === 1 && resource === "memory-settings") return json(await updateMemorySettings(workspaceId, await requestJson(request)));
  if (parts.length === 2 && resource === "skills") {
    await toggleSkill(workspaceId, id, (await requestJson(request, 200))?.enabled);
    return json({ ok: true });
  }
  if (parts.length === 2 && resource === "memory" && uuid.test(id)) {
    const input = await requestJson(request, 100000);
    return json(await (input?.action ? manageMemory(workspaceId, id, input) : saveMemory(workspaceId, id, input)));
  }
  if (parts.length === 1 && resource === "context7") throw new RequestError("managedByAdmin", 403);
  throw new RequestError("notFound", 404);
}, { mutation: true });

export const DELETE = workbenchHandler(async (_request, workspaceId, { parts = [] }) => {
  if (parts.length === 2 && parts[0] === "memory" && uuid.test(parts[1])) {
    await deleteMemory(workspaceId, parts[1], await requestJson(_request, 1024));
    return json({ ok: true });
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
