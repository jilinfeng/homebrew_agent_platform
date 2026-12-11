import { json, workbenchHandler } from "../../../src/workbench/http.js";
import { visibleWorkspaces } from "../../../src/workbench/workspaces/members.js";

export const runtime = "nodejs";
export const GET = workbenchHandler(async (_request, userId) =>
  json(await visibleWorkspaces(userId)), { accountOnly: true });
