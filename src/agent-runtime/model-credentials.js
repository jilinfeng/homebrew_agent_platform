import { decryptCredential, encryptCredential } from "../capabilities/credentials.js";
import { database } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { models, supportsImageInput } from "./model-options.js";
import { modelProfile } from "./pi-session.js";
import { requireModel, runtimeConfig } from "../config/runtime.js";

export const modelBinding = (workspace, model) => `model:${workspace}:${model}`;

export async function workspaceModel(run, thinkingLevel, config) {
  if (config) requireModel(config, run.model);
  const { rows } = await database().query(`
    SELECT model, ciphertext, revision FROM p5_model_credentials
    WHERE workspace_id = $1 AND model IN ($2, 'deepseek') AND enabled AND ciphertext IS NOT NULL`,
  [run.workspace_id, run.model]);
  const selected = rows.find(({ model }) => model === run.model);
  if (!selected || (run.config_snapshot && selected.revision !== run.config_snapshot.modelCredential)) {
    throw new RequestError("modelCredentialUnavailable", 503);
  }
  const search = (!config || config.capabilities.web) && rows.find(({ model }) => model === "deepseek");
  const authorizedSearch = search && (!run.config_snapshot || run.config_snapshot.webCredential === search.revision);
  const apiKey = decryptCredential(modelBinding(run.workspace_id, run.model), selected.ciphertext);
  const profile = modelProfile(run.model, process.env, thinkingLevel);
  async function check(model, revision, capability) {
    const current = await runtimeConfig();
    if (capability) {
      if (!current.capabilities[capability]) throw new RequestError("toolDisabled", 403);
    } else requireModel(current, model);
    const { rowCount } = await database().query(`SELECT FROM p5_model_credentials
      WHERE workspace_id=$1 AND model=$2 AND revision=$3 AND enabled AND ciphertext IS NOT NULL`,
    [run.workspace_id, model, revision]);
    if (!rowCount) throw new RequestError("modelCredentialUnavailable", 503);
  }
  const authorize = config && (() => check(run.model, selected.revision));
  return {
    profile: { ...profile, apiKey, authorize, allowImages: supportsImageInput(run.model) }, authorize,
    modelCredential: selected.revision,
    searchKey: authorizedSearch ? decryptCredential(modelBinding(run.workspace_id, "deepseek"), search.ciphertext) : undefined,
    webCredential: authorizedSearch ? search.revision : undefined,
    authorizeWeb: config && authorizedSearch ? () => check("deepseek", search.revision, "web") : undefined,
  };
}

// Initial server-side import for existing installations and isolated acceptance fixtures.
export async function importModelCredential(client, workspace, model, credential) {
  if (!uuid.test(workspace ?? "") || !models.includes(model) || !/^[\x21-\x7e]{1,512}$/.test(credential)) {
    throw new Error("Expected a workspace UUID, model ID and API key on stdin");
  }
  const result = await client.query(`
    INSERT INTO p5_model_credentials(workspace_id, model, ciphertext) VALUES ($1, $2, $3)
    ON CONFLICT DO NOTHING`, [workspace, model, encryptCredential(modelBinding(workspace, model), credential)]);
  if (!result.rowCount) throw new Error("This workspace already has a credential for that model");
}
