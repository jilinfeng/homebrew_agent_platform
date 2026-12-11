import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { json, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { downloadReport } from "../../../../src/automations/reports.js";
import {
  automationHistory, cancelAutomationRun, configureTaskExecution, createTask, runBriefingFromChat, runTaskNow, setTaskPaused,
} from "../../../../src/automations/tasks.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (_request, workspaceId, { parts = [] }) => {
  if (!parts.length) return json(await automationHistory(workspaceId));
  const [resource, id, action] = parts;
  if (parts.length === 2 && resource === "runs" && uuid.test(id)) {
    return json(await automationHistory(workspaceId, id));
  }
  if (parts.length === 3 && resource === "runs" && uuid.test(id) && action === "report") {
    const report = await downloadReport(workspaceId, id.toLowerCase());
    return new Response(report, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="briefing-${id}.md"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  }
  throw new RequestError("notFound", 404);
});

export const POST = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  const [resource, id, action] = parts;
  if (parts.length === 1 && resource === "tasks") {
    return json(await createTask(workspaceId, await requestJson(request, 12000)), 201);
  }
  if (parts.length === 1 && resource === "briefing") {
    return json(await runBriefingFromChat(workspaceId, await requestJson(request, 12000)), 202);
  }
  if (parts.length === 3 && typeof id === "string" && uuid.test(id)) {
    const target = id.toLowerCase();
    if (resource === "tasks" && action === "run") {
      const input = await requestJson(request, 2048);
      return json(await runTaskNow(workspaceId, target, input?.id), 202);
    }
    if (resource === "tasks" && action === "execution") {
      return json(await configureTaskExecution(workspaceId, target, await requestJson(request, 4096)));
    }
    if (resource === "tasks" && ["pause", "resume"].includes(action)) {
      return json(await setTaskPaused(workspaceId, target, action === "pause"));
    }
    if (resource === "runs" && action === "cancel") {
      return json(await cancelAutomationRun(workspaceId, target));
    }
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
