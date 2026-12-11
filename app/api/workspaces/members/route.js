import { json, requestJson, requireManager, workbenchHandler } from "../../../../src/workbench/http.js";
import { changeMember, listMembers } from "../../../../src/workbench/workspaces/members.js";

export const runtime = "nodejs";
export const GET = workbenchHandler(async () => {
  requireManager();
  return json(await listMembers());
});

export const POST = workbenchHandler(async (request) => {
  requireManager();
  return json(await changeMember(await requestJson(request, 2048)));
}, { mutation: true });
