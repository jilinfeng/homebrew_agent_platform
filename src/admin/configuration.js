import { isDeepStrictEqual } from "node:util";
import { models } from "../agent-runtime/model-options.js";
import { capabilities, controlledTools } from "../config/options.js";
import { database } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";

const fields = ["defaultModel", "models", "capabilities", "tools", "skillPins"];
const object = (value) => value && typeof value === "object" && !Array.isArray(value);

export function optionalVersion(value) {
  if (value === null) return null;
  if (typeof value !== "string" || !uuid.test(value)) throw new RequestError("invalidVersion", 400);
  return value.toLowerCase();
}

export function checkedReason(value) {
  const reason = typeof value === "string" ? value.trim() : "";
  if (!reason || [...reason].length > 500 || /\p{Cc}/u.test(reason)) throw new RequestError("invalidReason", 400);
  return reason;
}

function validateDocument(document, workspace, state) {
  const invalid = () => { throw new RequestError("invalidConfiguration", 400); };
  if (!object(document) || Object.keys(document).some((key) => !fields.includes(key))) invalid();
  const { defaultModel, models: allowed, capabilities: caps, tools, skillPins } = document;
  if (allowed !== undefined && (!Array.isArray(allowed) || new Set(allowed).size !== allowed.length ||
    allowed.some((model) => !models.includes(model)))) invalid();
  if (defaultModel !== undefined && !models.includes(defaultModel)) invalid();
  const available = workspace ? state.platform.models.filter((model) => !allowed || allowed.includes(model)) : allowed;
  if (defaultModel !== undefined && !available?.includes(defaultModel)) invalid();
  if (caps !== undefined && (!object(caps) || Object.entries(caps).some(([name, value]) =>
    !capabilities.includes(name) || typeof value !== "boolean" || (workspace && value)))) invalid();
  if (tools !== undefined && (!object(tools) || Object.entries(tools).some(([name, level]) =>
    !controlledTools.includes(name) || !Number.isInteger(level) || level < (name === "memory_edit" ? 1 : 0) || level > 2 ||
      (workspace && level < state.platform.tools[name] && level !== state.document.tools?.[name])))) invalid();
  if (skillPins !== undefined && (!workspace || !object(skillPins) || Object.entries(skillPins).some(([name, value]) =>
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 ||
      !state.skills.some((skill) => skill.name === name && (value === false || skill.id === value))))) invalid();
  if (!workspace && (!defaultModel || !allowed?.length || !caps || !tools ||
    capabilities.some((name) => !Object.hasOwn(caps, name)) || controlledTools.some((name) => !Object.hasOwn(tools, name)))) invalid();
  return document;
}

export async function configurationState({ token }, workspace) {
  const { rows: [{ state }] } = await database().query("SELECT workbench_admin.config_state($1,$2) AS state", [token, workspace]);
  if (!state) throw new RequestError("notFound", 404);
  return state;
}

export async function runConfiguration({ token }, workspace, run, kind) {
  const { rows: [{ snapshot }] } = await database().query("SELECT workbench_admin.run_config($1,$2,$3,$4) AS snapshot", [token, workspace, run, kind]);
  return snapshot;
}

function actionError(error) {
  return new RequestError(error, error === "notFound" ? 404 : error === "staleConfiguration" ? 409 : 400);
}

export async function configure(session, workspace, input, preview = false) {
  const state = await configurationState(session, workspace);
  const expected = optionalVersion(input?.expectedVersion);
  const platform = optionalVersion(input?.expectedPlatformVersion);
  if (expected !== state.version || platform !== state.effective.platformVersion) throw actionError("staleConfiguration");
  const restore = input?.restoreVersion == null ? null : optionalVersion(input.restoreVersion);
  let document;
  if (restore) {
    const { rows: [historical] } = await database().query("SELECT workbench_admin.config_revision($1,$2,$3) AS document",
      [session.token, workspace, restore]);
    if (!historical.document) throw actionError("notFound");
    document = historical.document;
  } else document = validateDocument(input?.document, workspace, state);
  if (preview) {
    const diff = fields.flatMap((field) => isDeepStrictEqual(state.document[field], document[field]) ? [] :
      [{ field, before: state.document[field] ?? null, after: document[field] ?? null }]);
    return { diff, version: expected, platformVersion: platform, restoreVersion: restore };
  }
  const { rows: [{ result }] } = await database().query("SELECT workbench_admin.publish_config($1,$2,$3,$4,$5,$6,$7) AS result",
    [session.token, workspace, expected, platform, restore, JSON.stringify(document), checkedReason(input.reason)]);
  if (result.error) throw actionError(result.error);
  return result;
}
