import { database, transaction } from "../database/client.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { models } from "../agent-runtime/model-options.js";
import { RequestError, uuid } from "../workbench/request.js";
import { digest } from "./memory-files.js";

function destination(model) {
  const { provider, baseUrl, id } = modelProfile(model);
  const hash = digest(JSON.stringify([provider, baseUrl, id]));
  return { hash, origin: new URL(baseUrl).origin, id };
}

export const memoryEndpoint = (model) => destination(model).hash;

export function organizerModel() {
  const name = process.env.MEMORY_ORGANIZER_MODEL;
  return ["deepseek", "qwen"].includes(name) ? name : null;
}

export function organizerTarget() {
  const model = organizerModel();
  return model ? `${model}:${memoryEndpoint(model)}` : null;
}

export async function memorySettings(workspace, client = database()) {
  const { rows: [row] } = await client.query(`SELECT enabled,version,endpoints,organizer,semantic,
    ARRAY(SELECT id FROM p5_projects p WHERE p.workspace_id=$1 AND p.id=ANY(s.excluded)) AS excluded
    FROM memory_settings s WHERE workspace_id=$1`, [workspace]);
  const destinations = Object.fromEntries(models.map((m) => [m, destination(m)]));
  const organizer = organizerModel();
  return {
    semanticAvailable: Boolean(organizer && process.env.MEMORY_SEMANTIC === "1"),
    semantic: Boolean(process.env.MEMORY_SEMANTIC === "1" && row?.semantic && organizer &&
      row.organizer === organizer && row.endpoints[organizer] === destinations[organizer].hash),
    organizer, automatic: Boolean(row?.enabled && organizer && row.organizer === organizer &&
      row.endpoints[organizer] === destinations[organizer].hash),
    enabled: row?.enabled ?? true, version: row?.version ?? null, destinations,
    models: models.filter((model) => row?.endpoints[model] && row.endpoints[model] === destinations[model].hash),
    excluded: row?.excluded ?? [],
  };
}

export function updateMemorySettings(workspace, input) {
  return transaction(database(), async (client) => {
    if (typeof input?.enabled !== "boolean" || !Array.isArray(input.models) || input.models.some((m) => !models.includes(m)) ||
        !Array.isArray(input.excluded) || input.excluded.some((id) => !uuid.test(id)) ||
        (input.version !== null && !uuid.test(input.version))) throw new RequestError("invalidMemory", 400);
    const { rowCount } = await client.query("SELECT FROM p5_projects WHERE workspace_id=$1 AND id=ANY($2::uuid[])", [workspace, input.excluded]);
    if (rowCount !== input.excluded.length) throw new RequestError("notFound", 404);
    if (input.models.some((m) => input.destinations?.[m]?.hash !== memoryEndpoint(m))) {
      throw new RequestError("memoryConflict", 409);
    }
    // Serialize consent changes with the version check and commit of an approved edit.
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    const organizer = organizerModel();
    if (typeof input.automatic !== "boolean" || (input.automatic && (!organizer || input.organizer !== organizer || !input.enabled || !input.models.includes(organizer)))) {
      throw new RequestError("invalidMemory", 400);
    }
    if (input.semantic === true && (!input.automatic || process.env.MEMORY_SEMANTIC !== "1")) {
      throw new RequestError("invalidMemory", 400);
    }
    const values = [workspace, input.enabled, Object.fromEntries(input.models.map((m) => [m, memoryEndpoint(m)])), input.excluded, input.automatic ? organizer : null, input.semantic === true];
    const result = input.version === null
      ? await client.query("INSERT INTO memory_settings(workspace_id,enabled,endpoints,excluded,organizer,semantic) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", values)
      : await client.query(`UPDATE memory_settings SET enabled=$2,endpoints=$3,excluded=$4,organizer=$5,semantic=$6,version=gen_random_uuid()
          WHERE workspace_id=$1 AND version=$7`, [...values, input.version]);
    if (!result.rowCount) throw new RequestError("memoryConflict", 409);
    return memorySettings(workspace, client);
  });
}
