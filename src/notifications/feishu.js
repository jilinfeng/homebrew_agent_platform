import { createHmac } from "node:crypto";
import { decryptCredential } from "../capabilities/credentials.js";
import { runtimeConfig } from "../config/runtime.js";
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";

const origin = "https://open.feishu.cn";
const hookPath = /^\/open-apis\/bot\/v2\/hook\/[a-z0-9-]{20,100}$/i;
export const feishuBinding = (workspace) => `feishu:${workspace}`;

export function feishuCredential(webhook, secret) {
  const url = typeof webhook === "string" && URL.parse(webhook);
  if (!url || url.origin !== origin || url.username || url.password || url.search || url.hash || !hookPath.test(url.pathname) ||
    (secret != null && secret !== "" && (typeof secret !== "string" || !/^[\x21-\x7e]{1,512}$/.test(secret)))) {
    throw new RequestError("invalidCredential", 400);
  }
  return { webhook: `${origin}${url.pathname}`, secret: secret || null };
}

export class FeishuDeliveryError extends RequestError {
  constructor(outcome, code) {
    super("connectionFailed", 502);
    this.outcome = outcome;
    this.code = code;
  }
}

export async function sendFeishu(credential, text) {
  const { webhook, secret } = feishuCredential(credential.webhook, credential.secret);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed = secret ? { timestamp, sign: createHmac("sha256", `${timestamp}\n${secret}`).digest("base64") } : {};
  let response;
  try {
    response = await fetch(webhook, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...signed, msg_type: "text", content: { text } }),
    });
  } catch (error) {
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(error.cause?.code)) {
      throw new FeishuDeliveryError("retrying", "connectFailed");
    }
    throw new FeishuDeliveryError("unknown", error.name === "TimeoutError" ? "providerTimeout" : "responseLost");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new FeishuDeliveryError("retrying", "rateLimited");
    if (response.status >= 500 || response.status === 408) throw new FeishuDeliveryError("unknown", "unconfirmedResponse");
    throw new FeishuDeliveryError("failed", "requestRejected");
  }
  const result = await response.json().catch((error) => {
    throw new FeishuDeliveryError("unknown", error.name === "TimeoutError" || error.name === "AbortError"
      ? "providerTimeout" : "invalidResponse");
  });
  const code = result?.code ?? result?.StatusCode;
  if (code === 11232) throw new FeishuDeliveryError("retrying", "rateLimited");
  if (typeof code !== "number") throw new FeishuDeliveryError("unknown", "invalidResponse");
  if (code !== 0) throw new FeishuDeliveryError("failed", "providerRejected");
}

export async function notifyWorkspaceByFeishu(workspace, text, revision) {
  const config = await runtimeConfig();
  if (!config.capabilities.feishu) throw new RequestError("connectionDisabled", 409);
  const { rows: [row] } = await database().query(`SELECT ciphertext FROM p5_feishu_credentials
    WHERE workspace_id=$1 AND enabled AND ciphertext IS NOT NULL AND revision=$2`, [workspace, revision]);
  if (!row) throw new RequestError("connectionDisabled", 409);
  let credential;
  try {
    credential = JSON.parse(decryptCredential(feishuBinding(workspace), row.ciphertext));
  } catch {
    throw new FeishuDeliveryError("failed", "invalidCredential");
  }
  await sendFeishu(credential, text);
}
