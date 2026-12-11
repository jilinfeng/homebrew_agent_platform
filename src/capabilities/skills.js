import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RequestError, uuid } from "../workbench/request.js";
import { database, transaction } from "../database/client.js";
import { runtimeConfig } from "../config/runtime.js";

const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const pathPattern = /^(references|assets|scripts)(?:\/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)+$/u;
const versionPattern = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalidSkill() { return new RequestError("invalidSkill", 400); }

function checkPackage(input) {
  if (typeof input?.markdown !== "string" || Buffer.byteLength(input.markdown) > 24000 ||
      input.markdown.includes("\0") || typeof input.version !== "string" || !versionPattern.test(input.version) ||
      !Array.isArray(input.keywords) || input.keywords.length > 12 ||
      !Array.isArray(input.attachments) || input.attachments.length > 16) throw invalidSkill();

  const keywords = [...new Set(input.keywords.map((keyword) => {
    if (typeof keyword !== "string" || keyword.length > 50 || !/[\p{L}\p{N}]{2}/u.test(keyword)) throw invalidSkill();
    return keyword.trim().normalize("NFKC").toLowerCase();
  }))];
  const attachments = Object.create(null);
  let totalBytes = 0;
  for (const { path, data } of input.attachments.map((file) => file || {})) {
    if (typeof path !== "string" || path.length > 180 || !pathPattern.test(path) ||
        Object.hasOwn(attachments, path) || typeof data !== "string" || data.length > 86000 ||
        !base64Pattern.test(data)) throw invalidSkill();
    const bytes = Buffer.from(data, "base64");
    totalBytes += bytes.length;
    if (bytes.length > 64000 || totalBytes > 256000) throw invalidSkill();
    attachments[path] = data;
  }
  return { markdown: input.markdown, version: input.version, keywords, attachments };
}

export async function importSkill(workspaceId, input) {
  const { markdown, version, keywords, attachments } = checkPackage(input);
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(markdown) || !/\r?\n---[ \t]*(?:\r?\n|$)/.test(markdown)) throw invalidSkill();
  let parsed;
  try {
    parsed = parseFrontmatter(markdown);
  } catch {
    throw invalidSkill();
  }
  const { frontmatter, body: instructions } = parsed;
  const { name, description, "disable-model-invocation": manualOnly = false } = frontmatter || {};
  if (typeof name !== "string" || name.length > 64 || !namePattern.test(name) ||
      typeof description !== "string" || !description.trim() || description.length > 1024 ||
      typeof manualOnly !== "boolean" || !instructions.trim()) throw invalidSkill();

  return transaction(database(), async (client) => {
    await client.query("INSERT INTO p3_skills(workspace_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [workspaceId, name]);
    const { rows: [saved] } = await client.query(`
      INSERT INTO p3_skill_versions(workspace_id, name, version, description, instructions, keywords, manual_only, attachments)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id
    `, [workspaceId, name, version, description, instructions, keywords, manualOnly, attachments]);
    if (!saved) throw new RequestError("versionExists", 409);
    return saved;
  });
}

export async function listSkills(workspaceId, config) {
  const { rows } = await database().query(`
    SELECT v.id, v.name, v.version, v.description, v.keywords, v.manual_only AS "manualOnly", s.enabled,
      ARRAY(SELECT jsonb_object_keys(v.attachments) ORDER BY 1) AS attachments
    FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 ORDER BY v.name, v.created_at DESC, v.id DESC
  `, [workspaceId]);
  return config ? rows.map((skill) => ({ ...skill, enabled: skill.enabled && skillAllowed(config, skill) })) : rows;
}

function skillAllowed(config, { id, name }) {
  const selected = config.skillPins[name];
  return config.capabilities.skills && (selected === undefined || selected === id);
}

export async function toggleSkill(workspaceId, name, enabled) {
  if (!namePattern.test(name) || typeof enabled !== "boolean") throw invalidSkill();
  const { rowCount } = await database().query("UPDATE p3_skills SET enabled = $3 WHERE workspace_id = $1 AND name = $2",
    [workspaceId, name, enabled]);
  if (!rowCount) throw new RequestError("notFound", 404);
}

export async function checkedSkillVersion(client, workspaceId, value, config) {
  if (value == null) return null;
  if (typeof value !== "string" || !uuid.test(value)) throw invalidSkill();
  const { rows: [skill] } = await client.query(`
    SELECT v.id, v.name FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND v.id = $2 AND s.enabled
  `, [workspaceId, value]);
  if (!skill || (config && !skillAllowed(config, skill))) throw new RequestError("skillUnavailable", 404);
  return value.toLowerCase();
}

export function matchesPhrase(topic, phrase) {
  if (!phrase) return false;
  const text = topic.normalize("NFKC").toLowerCase();
  if (/\p{Script=Han}/u.test(phrase)) return text.includes(phrase);
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "u").test(text);
}

export async function selectSkill(workspaceId, topic, versionId, config) {
  const pool = database();
  if (config && !config.capabilities.skills) {
    if (versionId) throw new RequestError("skillUnavailable", 404);
    return undefined;
  }
  let selectedId = versionId;
  if (!selectedId) {
    const { rows } = await pool.query(`
      SELECT DISTINCT ON (v.name) v.id, v.name, v.keywords, v.manual_only
      FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
      WHERE v.workspace_id = $1 AND s.enabled
        AND ($2::jsonb->v.name IS NULL OR $2::jsonb->v.name = to_jsonb(v.id))
      ORDER BY v.name, v.created_at DESC, v.id DESC
    `, [workspaceId, JSON.stringify(config?.skillPins ?? {})]);
    selectedId = rows.find(({ name, keywords, manual_only }) =>
      !manual_only && [name, ...keywords].some((phrase) => matchesPhrase(topic, phrase)))?.id;
    if (!selectedId) return undefined;
  }

  const { rows: [skill] } = await pool.query(`
    SELECT v.id, v.name, v.version, v.description, v.instructions,
      ARRAY(SELECT jsonb_object_keys(v.attachments) ORDER BY 1) AS attachments
    FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND v.id = $2 AND s.enabled
  `, [workspaceId, selectedId]);
  if ((!skill || (config && !skillAllowed(config, skill))) && versionId) throw new RequestError("skillUnavailable", 404);
  return skill;
}

export async function skillAttachment(workspaceId, id, path, { requireEnabled = false } = {}) {
  if (!uuid.test(id) || typeof path !== "string" || path.length > 180 || !pathPattern.test(path)) {
    throw new RequestError("notFound", 404);
  }
  const { rows: [file] } = await database().query(`
    SELECT v.attachments ->> $3 AS data FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND v.id = $2 AND (NOT $4 OR s.enabled)
  `, [workspaceId, id, path, requireEnabled]);
  if (file?.data == null) throw new RequestError("notFound", 404);
  return Buffer.from(file.data, "base64");
}

export function attachmentTools(workspaceId, skill, config) {
  if (!skill?.attachments.some((path) => !path.startsWith("scripts/"))) return [];
  return [{
    name: "read_skill_attachment",
    label: "Read skill attachment",
    description: "Read a UTF-8 reference or asset from the selected skill version by its exact registered path.",
    parameters: Type.Object({ path: Type.String({ maxLength: 180 }) }),
    async execute(_id, { path }) {
      let text = "This attachment is unavailable or is not a UTF-8 reference or asset.";
      if (config && !skillAllowed(await runtimeConfig(), skill)) return { content: [{ type: "text", text }] };
      if (typeof path === "string" && !path.startsWith("scripts/")) {
        try {
          const decoded = textDecoder.decode(await skillAttachment(workspaceId, skill.id, path, { requireEnabled: true }));
          if (!decoded.includes("\0")) text = decoded.slice(0, 16000);
        } catch (error) {
          if (!(error instanceof RequestError || error instanceof TypeError)) throw error;
        }
      }
      return { content: [{ type: "text", text }] };
    },
  }];
}
