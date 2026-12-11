import { json, workbenchHandler } from "../../../src/workbench/http.js";

export const runtime = "nodejs";
export const GET = workbenchHandler(async (_request, workspaceId) => json({ id: workspaceId }));
