import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { database, databaseScope, transaction } from "../database/client.js";
import { allowGrowth, fileSize, lockStorage } from "../resources/storage.js";
import { RequestError, uuid } from "../workbench/request.js";
import { digest, entryName, memoryDirectory, memoryDocument, memoryIndex, publishFile, readMemoryFile, reconcileFiles } from "./memory-files.js";

export function validateMemory(input) {
  const text = (value) => typeof value === "string" ? value.trim() : "";
  const title = text(input?.title);
  const content = text(input?.content);
  const summary = text(input?.summary);
  if (!["preference", "fact", "decision"].includes(input?.kind) || !title || title.length > 100 ||
      !content || Buffer.byteLength(content) > 16384 || summary.length > 160 ||
      [title, content, summary].some((s) => s.includes("\0") || !s.isWellFormed())) {
    throw new RequestError("invalidMemory", 400);
  }
  return { kind: input.kind, title, content, summary, locked: input.locked !== false };
}

async function scopeFiles(client, workspace, projectId) {
  if (projectId !== null && (!uuid.test(projectId) || !(await client.query(
    "SELECT FROM p5_projects WHERE workspace_id=$1 AND id=$2", [workspace, projectId])).rowCount)) {
    throw new RequestError("notFound", 404);
  }
  const { rows } = await client.query(`
    SELECT id, kind, revision, locked, hash, source_run AS "sourceRun", project_id AS "projectId", updated_at AS "updatedAt"
    FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2
    ORDER BY updated_at DESC, id`, [workspace, projectId]);
  const dir = await memoryDirectory(workspace, projectId);
  const items = [];
  for (const row of rows) items.push(await readMemoryFile(dir, row));
  return { dir, items };
}

export async function listMemories(workspace, projectId = null) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, [projectId]);
}

export async function recallScope(workspace, projectId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, projectId === null ? [null] : [projectId, null]);
}

async function readScopes(workspace, scopes) {
  return transaction(database(), async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    const items = [];
    for (const projectId of scopes) {
      const scope = await scopeFiles(client, workspace, projectId);
      for (const item of scope.items) items.push(item);
    }
    return items;
  });
}

async function changeMemory(workspace, id, input, remove, authorize, sourceRun = null) {
  const projectId = input?.projectId ?? null;
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  const result = await transaction(database(), async (client) => {
    const limit = await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    if (await authorize?.(client, items) === false) return null;
    const old = items.find((item) => item.id === id);
    if (id && !old) throw new RequestError("notFound", 404);
    if (old && old.revision !== input?.revision) throw new RequestError("memoryConflict", 409);
    if (remove) {
      await client.query(`INSERT INTO memory_blocks(workspace_id,topic) VALUES($1,$2) ON CONFLICT DO NOTHING`,
        [workspace, memoryTopic(projectId, old.title)]);
      await client.query("DELETE FROM p3_memories WHERE id=$1 AND workspace_id=$2", [id, workspace]);
      return { ok: true };
    }
    const item = { ...validateMemory(input), projectId, id: id || randomUUID(), revision: (old?.revision ?? 0) + 1 };
    const raw = memoryDocument(item);
    const entries = join(dir, "entries");
    const next = [item, ...items.filter((m) => m.id !== id)];
    const growth = Buffer.byteLength(raw) + Buffer.byteLength(memoryIndex(next)) -
      await fileSize(join(dir, "MEMORY.md")) - (old ? await fileSize(join(entries, entryName(old))) : 0);
    await allowGrowth(workspace, limit, growth);
    await publishFile(entries, entryName(item), raw);
    const params = [workspace, item.id, item.kind, item.locked, digest(raw), item.revision];
    const { rows: [saved] } = await client.query(id ? `
      UPDATE p3_memories SET source_run=NULL, kind=$3, locked=$4, hash=$5, revision=$6, updated_at=clock_timestamp()
      WHERE workspace_id=$1 AND id=$2 RETURNING updated_at AS "updatedAt"` : `
      INSERT INTO p3_memories(workspace_id,id,kind,locked,hash,revision,project_id,source_run)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING updated_at AS "updatedAt"`,
    id ? params : [...params, projectId, sourceRun]);
    if (!saved) throw new RequestError("memoryConflict", 409);
    return { ...item, ...saved };
  });
  if (!result) return null;
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    await reconcileFiles(dir, items);
  });
  return result;
}

export const memoryTopic = (project, title) => digest(JSON.stringify([project, title.normalize("NFKC").trim().toLowerCase()]));
export const saveLearnedMemory = (workspace, input, runId, authorize) =>
  changeMemory(workspace, null, { ...input, locked: false }, false, authorize, runId);

export const saveMemory = (workspace, id, input, authorize) => changeMemory(workspace, id, input, false, authorize);
export const deleteMemory = (workspace, id, input) => changeMemory(workspace, id, input, true);

export function searchMemories(items, topic, preferences = false) {
  const normalize = (s) => s.normalize("NFKC").toLowerCase();
  const query = normalize(topic.trim());
  const words = new Set(query.match(/[a-z0-9_]+/g));
  for (const match of query.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1]);
  return items.map((item) => {
    const title = normalize(item.title);
    const body = normalize(item.summary + " " + item.content);
    let score = preferences && item.kind === "preference" ? 1 : 0;
    if (query && (title.includes(query) || query.includes(title))) score += 16;
    if (query && body.includes(query)) score += 8;
    for (const word of words) score += title.includes(word) ? 4 : body.includes(word) ? 1 : 0;
    return { item, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).map(({ item }) => item);
}
