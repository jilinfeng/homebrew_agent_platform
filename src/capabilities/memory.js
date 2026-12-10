import { database } from "../workbench/database.js";
import { RequestError } from "../workbench/chats.js";
import { matchesPhrase } from "./skills.js";

const columns = 'id, kind, title, content, updated_at AS "updatedAt"';

export async function listMemories(workspaceId) {
  const { rows } = await database().query(`
    SELECT ${columns} FROM p3_memories WHERE workspace_id = $1 ORDER BY updated_at DESC, id
  `, [workspaceId]);
  return rows;
}

export async function saveMemory(workspaceId, id, input) {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const content = typeof input?.content === "string" ? input.content.trim() : "";
  if (!["preference", "fact", "decision"].includes(input?.kind) || !title || title.length > 100 ||
      !content || content.length > 1200 || title.includes("\0") || content.includes("\0")) {
    throw new RequestError("invalidMemory", 400);
  }
  const query = id ? `
    UPDATE p3_memories SET kind = $2, title = $3, content = $4, updated_at = clock_timestamp()
    WHERE workspace_id = $1 AND id = $5 RETURNING ${columns}
  ` : `
    INSERT INTO p3_memories(workspace_id, kind, title, content) VALUES ($1, $2, $3, $4)
    RETURNING ${columns}
  `;
  const values = [workspaceId, input.kind, title, content];
  if (id) values.push(id);
  const { rows: [saved] } = await database().query(query, values);
  if (!saved) throw new RequestError("notFound", 404);
  return saved;
}

export async function deleteMemory(workspaceId, id) {
  const { rowCount } = await database().query("DELETE FROM p3_memories WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
  if (!rowCount) throw new RequestError("notFound", 404);
}

export async function recallMemories(workspaceId, topic) {
  const { rows } = await database().query(`
    SELECT kind, title, content FROM p3_memories WHERE workspace_id = $1
    ORDER BY (kind = 'preference') DESC, updated_at DESC, id LIMIT 200
  `, [workspaceId]);
  return rows.filter(({ kind, title }) => {
    if (kind === "preference") return true;
    const normalized = title.normalize("NFKC").toLowerCase();
    const words = normalized.match(/[\p{Script=Han}]{2,}|[a-z0-9]{4,}/gu) ?? [];
    return [normalized, ...words].some((phrase) => matchesPhrase(topic, phrase));
  }).slice(0, 6);
}
