import { RequestError } from "../workbench/request.js";

export const resourceLimits = [
  ["queue", "工作区排队数", 1, 1000],
  ["globalQueue", "全局排队数", 1, 10000],
  ["concurrency", "工作区并发数", 1, 32],
  ["globalConcurrency", "全局并发数", 1, 64],
  ["chatSeconds", "聊天执行时长（秒）", 1, 900],
  ["automationSeconds", "定时任务执行时长（秒）", 1, 180],
  ["cpuMillis", "沙箱 CPU（毫核）", 100, 8000],
  ["memoryMiB", "沙箱内存（MiB）", 64, 8192],
  ["pids", "沙箱进程及线程数", 16, 1024],
  ["storageBytes", "工作区文件和产物（字节）", 0, 1099511627776],
];
export const globalResource = (key) => key.startsWith("global");

export const queueErrors = ["resourceWorkspaceQueueFull", "resourceGlobalQueueFull"];
export const storageAndSandboxErrors = ["resourceStorageFull", "resourceSandboxStorageFull", "resourceMemoryFull", "resourcePidsFull"];

export async function recordResourceDenial(client, kind, id, reason) {
  await client.query("SELECT workbench_scope.record_resource_denial($1,$2,$3)", [kind, id, reason])
    .catch((error) => console.error("Could not record resource limit", error.code || error.name));
}

export async function queueLimit(client) {
  const { rows: [{ reason }] } = await client.query("SELECT workbench_scope.admit_queue() AS reason");
  return reason;
}

export async function reserveExecution(client, kind, id) {
  const { rows: [{ limits }] } = await client.query("SELECT workbench_scope.reserve_run_resource($1,$2) AS limits", [kind, id]);
  return limits;
}

export async function resourcePolicy(client) {
  const { rows: [{ limits }] } = await client.query("SELECT workbench_scope.resource_limits() AS limits");
  return limits;
}

export function checkGrowth(used, delta, limit) {
  if (limit != null && delta > 0 && used + delta > limit) throw new RequestError("resourceStorageFull", 429);
}
