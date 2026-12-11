import { modelBinding } from "../agent-runtime/model-credentials.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { decryptCredential, encryptCredential } from "../capabilities/credentials.js";
import { checkContext7Credential, context7Binding } from "../capabilities/mcp.js";
import { connectionKinds } from "../config/options.js";
import { database } from "../database/client.js";
import { feishuBinding, feishuCredential, sendFeishu } from "../notifications/feishu.js";
import { RequestError } from "../workbench/request.js";
import { checkedReason, optionalVersion } from "./configuration.js";

function binding(workspace, kind) {
  if (kind === "context7") return context7Binding(workspace);
  if (kind === "feishu") return feishuBinding(workspace);
  return modelBinding(workspace, kind);
}

export async function credentialSettings({ token }, workspace) {
  const { rows: [{ settings }] } = await database().query("SELECT workbench_admin.credentials($1,$2) AS settings", [token, workspace]);
  if (!settings) throw new RequestError("notFound", 404);
  return settings;
}

export async function changeCredential({ token }, workspace, kind, input) {
  const { action, credential, secret } = input ?? {};
  if (!connectionKinds.includes(kind) || !["bind", "rotate", "enable", "disable", "revoke"].includes(action)) {
    throw new RequestError("invalidCredential", 400);
  }
  let encrypted = null;
  if (action === "bind" || action === "rotate") {
    let value = credential;
    if (kind === "feishu") value = JSON.stringify(feishuCredential(credential, secret));
    else if (typeof value !== "string" || !(kind === "context7" ? /^[A-Za-z0-9._~-]{1,512}$/ : /^[\x21-\x7e]{1,512}$/).test(value)) {
      throw new RequestError("invalidCredential", 400);
    }
    encrypted = encryptCredential(binding(workspace, kind), value);
  }
  const { rows: [{ result }] } = await database().query("SELECT workbench_admin.change_credential($1,$2,$3,$4,$5,$6,$7) AS result",
    [token, workspace, kind, optionalVersion(input.expectedVersion), action, encrypted, checkedReason(input.reason)]);
  if (result.error) throw new RequestError(result.error, result.error === "staleConfiguration" ? 409 : result.error === "notFound" ? 404 : 400);
  return result;
}

export async function testCredential({ token }, workspace, kind) {
  if (!connectionKinds.includes(kind)) throw new RequestError("notFound", 404);
  const { rows: [row] } = await database().query("SELECT * FROM workbench_admin.credential_for_test($1,$2,$3)", [token, workspace, kind]);
  if (!row?.enabled || !row.ciphertext) throw new RequestError("connectionDisabled", 409);
  let connected = false;
  try {
    const key = decryptCredential(binding(workspace, kind), row.ciphertext);
    if (kind === "context7") await checkContext7Credential(key);
    else if (kind === "feishu") await sendFeishu(JSON.parse(key), "Agent 管理端 · 飞书通知连接测试");
    else {
      const profile = modelProfile(kind);
      const endpoint = (profile.baseUrl ?? "https://api.deepseek.com").replace(/\/+$/, "") + "/chat/completions";
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(12000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: profile.id, max_tokens: 8, messages: [{ role: "user", content: "Reply OK." }] }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new RequestError("connectionFailed", 502);
    }
    connected = true;
  } catch {
    throw new RequestError("connectionFailed", 502);
  } finally {
    await database().query("SELECT workbench_admin.audit_credential_test($1,$2,$3,$4,$5)",
      [token, workspace, kind, row.revision, connected]);
  }
  return { ok: true, revision: row.revision };
}
