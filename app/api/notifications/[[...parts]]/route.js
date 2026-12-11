import { notificationSettings, notificationTarget, saveNotificationSettings } from "../../../../src/notifications/settings.js";
import { json, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (_request, workspace, { parts = [] }) => {
  if (!parts.length) return json(await notificationSettings(workspace));
  if (parts.length === 1 && uuid.test(parts[0])) return json(await notificationTarget(workspace, parts[0]));
  throw new RequestError("notFound", 404);
});

export const POST = workbenchHandler(async (request, workspace, { parts = [] }) => {
  if (parts.length) throw new RequestError("notFound", 404);
  return json(await saveNotificationSettings(workspace, await requestJson(request, 1024)));
}, { mutation: true });
