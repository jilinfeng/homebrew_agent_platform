import { evaluationReports, healthOverview, operateRun, operationRuns, operationsTimeline, opsFilters } from "../../../../src/admin/operations-center.js";
import { resourceQuotas, saveResourceQuotas } from "../../../../src/admin/resources.js";
import { adminSession } from "../../../../src/admin/auth.js";
import { configurationState, configure, runConfiguration } from "../../../../src/admin/configuration.js";
import { changeCredential, credentialSettings, testCredential } from "../../../../src/admin/credentials.js";
import { saveUsageBudget, usageBudget, usageFilters, usageReport } from "../../../../src/admin/usage.js";
import { adminFilters, cancelQueuedChat, checkedId, disabledTools, listAudit, listRunNotifications, listRuns, listWorkspaces, setToolPolicy } from "../../../../src/admin/operations.js";
import { workbenchOrigins } from "../../../../src/workbench/auth.js";
import { json, requestJson } from "../../../../src/workbench/http.js";
import { RequestError } from "../../../../src/workbench/request.js";

export const runtime = "nodejs";

function adminHandler(operation) {
  return async (request, { params }) => {
    try {
      const session = await adminSession(request.headers);
      if (!session) throw new RequestError("adminSignInRequired", 401);
      const { parts } = await params;
      return json(await operation(request, session, parts));
    } catch (error) {
      if (error instanceof RequestError) return json({ error: error.message }, error.status);
      if (error.code === "42501" && error.message === "Administrator session required") {
        return json({ error: "adminSignInRequired" }, 401);
      }
      console.error("Admin request failed", error.code || error.name);
      return json({ error: "unavailable" }, 503);
    }
  };
}

export const GET = adminHandler(async (request, session, parts) => {
  const params = new URL(request.url).searchParams;
  if (parts[0] === "operations") {
    if (parts.length === 1) return operationRuns(session, opsFilters(params));
    if (parts.length === 2 && parts[1] === "health") return healthOverview(session);
    if (parts.length === 2 && parts[1] === "evaluations") return { items: await evaluationReports(session) };
    if (parts.length === 4) return operationsTimeline(session, checkedId(parts[1]), parts[2], checkedId(parts[3]));
  }
  if (parts[0] === "usage") {
    const filters = usageFilters(params);
    if (parts.length === 1) return usageReport(session, filters);
    if (parts.length === 2 && parts[1] === "budget") return usageBudget(session, filters.workspace);
  }
  const filters = adminFilters(params);
  if (parts.length === 1 && parts[0] === "resources") return resourceQuotas(session, filters.workspace);
  if (parts.length === 1 && parts[0] === "configuration") return configurationState(session, filters.workspace);
  if (parts.length === 1 && parts[0] === "audit") return listAudit(session, filters);
  if (parts.length === 1 && parts[0] === "workspaces") return listWorkspaces(session, filters);
  if (parts.length === 3 && parts[0] === "workspaces" && parts[2] === "runs") {
    return listRuns(session, { ...filters, workspace: checkedId(parts[1]) });
  }
  if (parts.length === 3 && parts[0] === "workspaces" && parts[2] === "tool-policy") {
    return { disabled: await disabledTools(session, checkedId(parts[1])) };
  }
  if (parts.length === 3 && parts[0] === "workspaces" && parts[2] === "credentials") {
    return credentialSettings(session, checkedId(parts[1]));
  }
  if (parts.length === 5 && parts[0] === "workspaces" && parts[2] === "runs" && parts[4] === "configuration") {
    const kind = new URL(request.url).searchParams.get("kind") ?? "chat";
    return { snapshot: await runConfiguration(session, checkedId(parts[1]), checkedId(parts[3]), kind) };
  }
  if (parts.length === 5 && parts[0] === "workspaces" && parts[2] === "runs" && parts[4] === "notifications") {
    return { notifications: await listRunNotifications(session, checkedId(parts[1]), checkedId(parts[3]), params.get("kind") ?? "chat") };
  }
  throw new RequestError("notFound", 404);
});

export const POST = adminHandler(async (request, session, parts) => {
  if (!workbenchOrigins().includes(request.headers.get("origin"))) throw new RequestError("badOrigin", 403);
  const [resource, workspace, collection, run, action] = parts;
  if (resource === "operations" && parts.length === 4) {
    return operateRun(session, checkedId(workspace), collection, checkedId(run), await requestJson(request, 4096));
  }
  if (parts.length === 2 && resource === "usage" && workspace === "budget") {
    const filters = usageFilters(new URL(request.url).searchParams);
    return saveUsageBudget(session, filters.workspace, await requestJson(request, 4096));
  }
  if (resource === "resources" && parts.length === 1) {
    const { workspace: target } = adminFilters(new URL(request.url).searchParams);
    return saveResourceQuotas(session, target, await requestJson(request, 4096));
  }
  if (resource === "configuration" && (parts.length === 1 || (parts.length === 2 && workspace === "preview"))) {
    const { workspace: target } = adminFilters(new URL(request.url).searchParams);
    return configure(session, target, await requestJson(request, 16000), parts.length === 2);
  }
  if (resource === "workspaces" && collection === "credentials") {
    const target = checkedId(workspace);
    if (parts.length === 5 && action === "test") return testCredential(session, target, run);
    if (parts.length === 4) return changeCredential(session, target, run, await requestJson(request, 8192));
  }
  if (parts.length === 3 && resource === "workspaces" && collection === "tool-policy") {
    return setToolPolicy(session, checkedId(workspace), await requestJson(request, 4096));
  }
  if (parts.length === 5 && resource === "workspaces" && collection === "runs" && action === "cancel") {
    return cancelQueuedChat(session, checkedId(workspace), checkedId(run), await requestJson(request, 8192));
  }
  throw new RequestError("notFound", 404);
});
