import { database } from "../database/client.js";
import { globalResource, resourceLimits } from "../resources/limits.js";
import { workspaceStorage } from "../resources/storage.js";
import { RequestError } from "../workbench/request.js";
import { checkedReason, optionalVersion } from "./configuration.js";

export async function resourceQuotas({ token }, workspace) {
  const { rows: [{ policy }] } = await database().query("SELECT workbench_admin.resource_policy($1,$2) AS policy", [token, workspace]);
  if (!policy) throw new RequestError("notFound", 404);
  if (!workspace) return { ...policy, storage: null };
  const { rows: [{ bytes }] } = await database().query("SELECT workbench_admin.chat_image_bytes($1,$2) AS bytes", [token, workspace]);
  return { ...policy, storage: await workspaceStorage(workspace, Number(bytes)) };
}

export async function saveResourceQuotas({ token }, workspace, input) {
  const { limits } = input ?? {};
  if (!limits || typeof limits !== "object" || Array.isArray(limits) ||
    Object.entries(limits).some(([key, value]) => (workspace && globalResource(key)) ||
      !resourceLimits.some(([name, , min, max]) => name === key && Number.isSafeInteger(value) && value >= min && value <= max))) {
    throw new RequestError("invalidResourcePolicy", 400);
  }
  const { rows: [{ result }] } = await database().query("SELECT workbench_admin.save_resource_policy($1,$2,$3,$4,$5,$6) AS result",
    [token, workspace, optionalVersion(input.expectedVersion), optionalVersion(input.expectedPlatformVersion),
      JSON.stringify(limits), checkedReason(input.reason)]);
  if (result.error) throw new RequestError(result.error,
    result.error === "staleResourcePolicy" ? 409 : result.error === "notFound" ? 404 : 400);
  return result;
}
