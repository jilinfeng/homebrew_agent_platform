import { database } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";

export const pageSize = 30;

export async function listRunNotifications({ token }, workspace, run, kind) {
  if (!["chat", "automation"].includes(kind)) throw new RequestError("invalidFilter", 400);
  const { rows } = await database().query("SELECT * FROM workbench_admin.run_notification_deliveries($1,$2,$3,$4)",
    [token, workspace, kind, run]);
  return rows;
}

export function checkedId(value) {
  if (typeof value !== "string" || !uuid.test(value)) throw new RequestError("invalidId", 400);
  return value;
}

export function adminFilters(params) {
  const q = params.get("q")?.trim() ?? "";
  const workspace = params.get("workspace");
  const run = params.get("run");
  const page = params.get("page") ?? "1";
  if (!/^[1-9]\d{0,6}$/.test(page) || q.length > 254) throw new RequestError("invalidFilter", 400);
  return {
    q,
    workspace: workspace ? checkedId(workspace) : null,
    run: run ? checkedId(run) : null,
    page: Number(page),
  };
}

function pageResults(rows) {
  return { items: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}

export async function listWorkspaces({ token }, { q, workspace, page = 1 }) {
  const target = workspace ?? (uuid.test(q) ? q : null);
  const { rows } = await database().query("SELECT * FROM workbench_admin.workspaces($1, $2, $3, $4)",
    [token, target ? "" : q, target, (page - 1) * pageSize]);
  return pageResults(rows);
}

export async function listRuns({ token }, { workspace, run, page }) {
  const { rows } = await database().query("SELECT * FROM workbench_admin.runs($1, $2, $3, $4)",
    [token, workspace, run, (page - 1) * pageSize]);
  return pageResults(rows);
}

export async function listAudit({ token }, { workspace, run, page }) {
  const { rows } = await database().query("SELECT * FROM workbench_admin.audit_entries($1, $2, $3, $4)",
    [token, workspace, run, (page - 1) * pageSize]);
  return pageResults(rows);
}

export async function cancelQueuedChat({ token }, workspace, run, input) {
  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  if (!reason || [...reason].length > 500 || /\p{Cc}/u.test(reason)) throw new RequestError("invalidReason", 400);
  const { rows: [{ outcome }] } = await database().query("SELECT workbench_admin.cancel_queued_chat($1, $2, $3, $4) AS outcome",
    [token, workspace, run, reason]);
  if (outcome === "notFound") throw new RequestError(outcome, 404);
  if (outcome === "runNotQueued") throw new RequestError(outcome, 409);
  if (outcome === "invalidReason") throw new RequestError(outcome, 400);
  return { status: "cancelled", alreadyCancelled: outcome === "alreadyCancelled" };
}

export async function disabledTools({ token }, workspace) {
  const { rows: [{ tools }] } = await database().query("SELECT workbench_admin.disabled_tools($1,$2) AS tools", [token, workspace]);
  return tools;
}

export async function setToolPolicy({ token }, workspace, input) {
  const { tool, disabled, reason } = input ?? {};
  if (typeof tool !== "string" || typeof disabled !== "boolean" || typeof reason !== "string") {
    throw new RequestError("invalidToolPolicy", 400);
  }
  const { rows: [{ outcome }] } = await database().query("SELECT workbench_admin.set_tool_policy($1,$2,$3,$4,$5) AS outcome",
    [token, workspace, tool, disabled, reason.trim()]);
  if (outcome !== "ok") throw new RequestError(outcome, outcome === "notFound" ? 404 :
    ["staleConfiguration", "toolDisabledByPlatform"].includes(outcome) ? 409 : 400);
  return { disabled };
}
