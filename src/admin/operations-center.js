import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { checkedReason } from "./configuration.js";
import { adminFilters, pageSize } from "./operations.js";

export const runKinds = { chat: "聊天", automation: "定时任务" };
export const runStatuses = {
  queued: "排队中", running: "运行中", publishing: "交付中", completed: "已完成",
  failed: "失败", cancelled: "已取消", skipped: "已跳过",
};
export const operationLabels = {
  cancelRun: "取消运行", pauseSchedule: "暂停此任务的调度", resumeSchedule: "恢复此任务的调度",
  retryDelivery: "重新补交产物", reclaimSandbox: "回收孤立沙箱",
  reviewApplied: "记录已执行", reviewNotApplied: "记录未执行",
};

export function checkedKind(kind) {
  if (!Object.hasOwn(runKinds, kind)) throw new RequestError("invalidFilter", 400);
  return kind;
}

export function opsFilters(params) {
  const kind = params.get("kind") || null;
  const status = params.get("status") || null;
  if (kind) checkedKind(kind);
  if (status && !Object.hasOwn(runStatuses, status)) throw new RequestError("invalidFilter", 400);
  return { ...adminFilters(params), kind, status };
}

export async function healthOverview({ token }) {
  const { rows: [{ health }] } = await database().query("SELECT workbench_admin.ops_health($1) AS health", [token]);
  return health;
}

export async function operationRuns({ token }, { workspace, run, kind, status, page }) {
  const { rows } = await database().query("SELECT item FROM workbench_admin.ops_runs($1,$2,$3,$4,$5,$6) AS item",
    [token, workspace, run, kind, status, (page - 1) * pageSize]);
  return { items: rows.slice(0, pageSize).map(({ item }) => item), hasMore: rows.length > pageSize };
}

export async function operationsTimeline({ token }, workspace, kind, id) {
  const { rows: [{ detail }] } = await database().query("SELECT workbench_admin.ops_timeline($1,$2,$3,$4) AS detail",
    [token, workspace, checkedKind(kind), id]);
  if (!detail) throw new RequestError("notFound", 404);
  return detail;
}

export async function operateRun({ token }, workspace, kind, id, input) {
  const { action } = input ?? {};
  if (typeof action !== "string" || !Object.hasOwn(operationLabels, action)) throw new RequestError("invalidOperation", 400);
  const { rows: [{ outcome }] } = await database().query("SELECT workbench_admin.operate($1,$2,$3,$4,$5,$6) AS outcome",
    [token, workspace, checkedKind(kind), id, action, checkedReason(input.reason)]);
  if (outcome !== "ok") throw new RequestError(outcome, outcome === "operationConflict" ? 409 : outcome === "notFound" ? 404 : 400);
  return { status: "accepted" };
}

export async function evaluationReports({ token }) {
  const { rows } = await database().query("SELECT report FROM workbench_admin.ops_evaluations($1) AS report", [token]);
  return rows.map(({ report }) => report);
}
