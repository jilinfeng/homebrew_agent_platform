import { models } from "../agent-runtime/model-options.js";
import { database } from "../database/client.js";
import { budgetLimits } from "../usage/limits.js";
import { RequestError } from "../workbench/request.js";
import { checkedReason, optionalVersion } from "./configuration.js";
import { adminFilters, pageSize } from "./operations.js";

export const usageKinds = { chat: "聊天", automation: "定时任务", evaluation: "评测", memory: "记忆整理" };

export function usageFilters(params) {
  const { workspace, run, page } = adminFilters(params);
  const month = params.get("month") || null;
  const kind = params.get("kind") || null;
  const model = params.get("model") || null;
  if ((month && !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) ||
    (kind && !Object.hasOwn(usageKinds, kind)) || (model && !models.includes(model))) {
    throw new RequestError("invalidFilter", 400);
  }
  return { workspace, run, page, month, kind, model };
}

export async function usageBudget({ token }, workspace) {
  const { rows: [{ budget }] } = await database().query("SELECT workbench_admin.usage_budget($1,$2) AS budget", [token, workspace]);
  if (!budget) throw new RequestError("notFound", 404);
  return budget;
}

export async function usageReport({ token }, { workspace, run, page, month, kind, model }) {
  const { rows: [{ report }] } = await database().query("SELECT workbench_admin.usage_report($1,$2,$3,$4,$5,$6,$7) AS report",
    [token, workspace, month && `${month}-01`, run, kind, model, (page - 1) * pageSize]);
  return { summary: report.summary, items: report.items.slice(0, pageSize), hasMore: report.items.length > pageSize };
}

export async function saveUsageBudget({ token }, workspace, input) {
  const { limits } = input ?? {};
  if (!limits || typeof limits !== "object" || Array.isArray(limits) ||
    Object.entries(limits).some(([key, value]) => !budgetLimits.some(([name]) => name === key)
      || !Number.isSafeInteger(value) || value < 0 || value > 999999999999)) {
    throw new RequestError("invalidBudget", 400);
  }
  const { rows: [{ result }] } = await database().query("SELECT workbench_admin.save_usage_budget($1,$2,$3,$4,$5,$6) AS result",
    [token, workspace, optionalVersion(input.expectedVersion), optionalVersion(input.expectedPlatformVersion),
      JSON.stringify(limits), checkedReason(input.reason)]);
  if (result.error) throw new RequestError(result.error, result.error === "staleBudget" ? 409 : result.error === "notFound" ? 404 : 400);
  return result;
}
