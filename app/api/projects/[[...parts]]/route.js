import {
  createProject, listProjects, projectBrowser, projectFile, projectMerge, projectView,
} from "../../../../src/workbench/projects/projects.js";
import { json, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { RequestError } from "../../../../src/workbench/request.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (request, workspace, { parts = [] }) => {
  if (!parts.length) return json(await listProjects(workspace));
  const [id, resource] = parts;
  const query = new URL(request.url).searchParams;
  if (parts.length === 1) return json(await projectView(workspace, id, query.get("session")));
  if (parts.length === 2 && resource === "file") {
    return json(await projectFile(workspace, id, query.get("path"), query.get("session")));
  }
  if (parts.length === 2 && ["directory", "preview", "html", "download"].includes(resource)) {
    const result = await projectBrowser(workspace, id, query.get("session"), query.get("path") ?? "", resource);
    return result instanceof Response ? result : json(result, 200, { "Cache-Control": "no-store" });
  }
  throw new RequestError("notFound", 404);
});

export const POST = workbenchHandler(async (request, workspace, { parts = [] }) => {
  const input = await requestJson(request, 500000);
  if (!parts.length) return json(await createProject(workspace, input ?? undefined), 201);
  const [id, resource, action] = parts;
  if (parts.length === 2 && resource === "file") {
    return json(await projectFile(workspace, id, input?.path, input?.session, input));
  }
  if (parts.length === 3 && resource === "merge" && ["preview", "confirm", "sync"].includes(action)) {
    return json(await projectMerge(workspace, id, input?.session, action, input));
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
