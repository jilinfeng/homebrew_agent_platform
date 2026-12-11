import { decryptCredential, encryptCredential } from "../capabilities/credentials.js";
import { database } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { models } from "./model-options.js";
import { modelProfile } from "./pi-session.js";

const binding = (workspace, model) => `model:${workspace}:${model}`;

export async function workspaceModel(run, thinkingLevel) {
  const { rows } = await database().query(`
    SELECT model, ciphertext FROM p5_model_credentials WHERE workspace_id = $1 AND model IN ($2, 'deepseek')`,
  [run.workspace_id, run.model]);
  const keys = new Map(rows.map(({ model, ciphertext }) =>
    [model, decryptCredential(binding(run.workspace_id, model), ciphertext)]));
  const apiKey = keys.get(run.model) ?? (run.model === "qwen" && !process.env.QWEN_API_KEY?.trim() ? "local" : null);
  if (!apiKey) throw new RequestError("modelCredentialUnavailable", 503);
  const profile = modelProfile(run.model, process.env, thinkingLevel);
  return { profile: { ...profile, apiKey }, searchKey: keys.get("deepseek") };
}

// Initial server-side import for existing installations and isolated acceptance fixtures.
export async function importModelCredential(client, workspace, model, credential) {
  if (!uuid.test(workspace ?? "") || !models.includes(model) || !/^[\x21-\x7e]{1,512}$/.test(credential)) {
    throw new Error("Expected a workspace UUID, model ID and API key on stdin");
  }
  const result = await client.query(`
    INSERT INTO p5_model_credentials(workspace_id, model, ciphertext) VALUES ($1, $2, $3)
    ON CONFLICT DO NOTHING`, [workspace, model, encryptCredential(binding(workspace, model), credential)]);
  if (!result.rowCount) throw new Error("This workspace already has a credential for that model");
}
