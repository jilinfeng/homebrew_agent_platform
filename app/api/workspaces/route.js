import { json, workbenchHandler } from "../../../src/p1/http.js";
import { visibleWorkspaces } from "../../../src/p5/members.js";

export const runtime = "nodejs";
export const GET = workbenchHandler(async (_request, userId) =>
  json(await visibleWorkspaces(userId)), { accountOnly: true });
