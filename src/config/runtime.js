import { supportsImageInput } from "../agent-runtime/model-options.js";
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";

export async function runtimeConfig(client = database()) {
  const { rows: [{ config }] } = await client.query("SELECT workbench_scope.runtime_config() AS config");
  if (!config) throw new RequestError("configurationUnavailable", 503);
  return config;
}

export function requireModel(config, model) {
  if (!config.models.includes(model)) throw new RequestError("modelDisabled", 409);
}

export async function workbenchModelOptions(config) {
  const { rows: [{ bindings }] } = await database().query("SELECT workbench_scope.model_binding_status() AS bindings");
  return {
    defaultModel: config.defaultModel,
    models: config.models.map((id) => ({ id, configured: bindings[id] === true, imageInput: supportsImageInput(id) })),
  };
}

export async function recordRunConfig(client, table, run, config, use) {
  const snapshot = {
    platformVersion: config.platformVersion,
    workspaceVersion: config.workspaceVersion,
    model: use.model ?? null,
    skillVersion: use.skillVersion ?? null,
    modelCredential: use.modelCredential ?? null,
    webCredential: use.webCredential ?? null,
    context7Credential: use.context7Credential ?? null,
    tools: config.tools,
    capabilities: config.capabilities,
    ...(run.approval_mode && { approvalMode: run.approval_mode }),
  };
  await client.query(`UPDATE ${table} SET config_snapshot=coalesce(config_snapshot,$2::jsonb) WHERE id=$1`,
    [run.id, JSON.stringify(snapshot)]);
  return run.config_snapshot ?? snapshot;
}
