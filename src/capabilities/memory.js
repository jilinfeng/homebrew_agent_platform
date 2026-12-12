import { capacityVictim, lifecycle } from "./memory-lifecycle.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { database, databaseScope, transaction } from "../database/client.js";
import { allowGrowth, fileSize, lockStorage } from "../resources/storage.js";
import { RequestError, uuid } from "../workbench/request.js";
import { digest, entryName, memoryFolder, memoryDirectory, memoryDocument, memoryIndex, publishFile, readMemoryFile, reconcileFiles } from "./memory-files.js";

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

export const visibleMemory = "stage <> 'archived' AND (deadline IS NULL OR deadline > now())";

async function scopeFiles(client, workspace, projectId, visibleOnly = false) {
  if (projectId !== null && (!uuid.test(projectId) || !(await client.query(
    "SELECT FROM p5_projects WHERE workspace_id=$1 AND id=$2", [workspace, projectId])).rowCount)) {
    throw new RequestError("notFound", 404);
  }
  const { rows } = await client.query(`
    SELECT id, kind, revision, locked, hash, stage, deadline, evidence, standing, explicit_evidence AS "explicitEvidence",
      supported_at AS "supportedAt",previous_hash AS "previousHash",deadline<=now() AS expired,
      previous_hash IS NOT NULL AND undo_until>now() AS "canUndo", source_run AS "sourceRun", project_id AS "projectId", updated_at AS "updatedAt"
    FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2
    ${visibleOnly ? "AND " + visibleMemory : ""}
    ORDER BY updated_at DESC, id`, [workspace, projectId]);
  const dir = await memoryDirectory(workspace, projectId);
  const items = [];
  // Bound open files per scope while preserving the database ranking.
  for (let i = 0; i < rows.length; i += 4) {
    items.push(...await Promise.all(rows.slice(i, i + 4).map((row) => readMemoryFile(dir, row))));
  }
  return { dir, items };
}

export async function listMemories(workspace, projectId = null) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, [projectId]);
}

export async function recallScope(workspace, projectId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, projectId === null ? [null] : [projectId, null], true);
}

async function readScopes(workspace, scopes, visibleOnly = false) {
  return transaction(database(), async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    const items = [];
    for (const projectId of scopes) {
      const scope = await scopeFiles(client, workspace, projectId, visibleOnly);
      for (const item of scope.items) items.push(item);
    }
    return items;
  });
}

async function reconcile(workspace, projectId) {
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    await reconcileFiles(dir, items);
  });
}

async function archive(client, dir, old) {
  const entry = { ...old, revision: old.revision + 1, stage: "archived" };
  const raw = memoryDocument(entry);
  await publishFile(join(dir, "archive"), entryName(entry), raw);
  await client.query(`UPDATE p3_memories SET stage='archived',deadline=now()+interval '90 days',
    revision=$2,hash=$3,previous_hash=NULL,undo_until=NULL,updated_at=now() WHERE id=$1`,
  [old.id, entry.revision, digest(raw)]);
  old.stage = "archived";
}

async function changeMemory(workspace, id, input, action, authorize, learned = null) {
  const projectId = input?.projectId ?? null;
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  const result = await transaction(database(), async (client) => {
    const limit = await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    if (await authorize?.(client, items) === false) return null;
    const old = items.find((item) => item.id === id);
    if (id && !old) throw new RequestError("notFound", 404);
    if (old && old.revision !== input?.revision) throw new RequestError("memoryConflict", 409);
    if (action === "forget") {
      await fence(client, workspace, projectId, old.title, input.neverLearn === true);
      await client.query("DELETE FROM p3_memories WHERE id=$1 AND workspace_id=$2", [id, workspace]);
      return { ok: true };
    }
    const inactive = old?.stage === "archived" || old?.expired === true;
    if (inactive !== (action === "restore") || (old?.stage === "archived" && old.expired)) {
      throw new RequestError("memoryConflict", 409);
    }
    if (action === "archive") {
      await archive(client, dir, old);
      return { ok: true };
    }
    let value = input;
    if (action === "restore") value = { ...old, locked: true };
    if (action === "undo") {
      if (!old.canUndo) throw new RequestError("memoryConflict", 409);
      const previous = await readMemoryFile(dir, { id, revision: old.revision - 1, hash: old.previousHash });
      value = { ...previous, locked: true };
    }
    let life = null;
    if (learned) {
      if (old && (!old.sourceRun || old.locked || old.expired)) return null;
      const same = old?.content === input.content;
      const ids = [...new Set([...learned.runs, ...(same ? old.evidence : [])])];
      const { rows } = await client.query(`SELECT r.id,r.created_at,r.session_id FROM p1_runs r
        JOIN p1_sessions s ON s.id=r.session_id WHERE r.workspace_id=$1 AND r.id=ANY($2)
        AND s.project_id IS NOT DISTINCT FROM $3 AND r.status='completed' AND NOT s.temporary
        AND NOT EXISTS(SELECT FROM p2_runs a WHERE a.execution_id=r.id)`, [workspace, ids, projectId]);
      if (rows.length !== ids.length) return null;
      const explicit = new Set([...learned.explicitRuns, ...(same ? old.explicitEvidence : [])]);
      for (const row of rows) row.explicit = explicit.has(row.id);
      life = lifecycle(input.kind, rows, same ? old : null);
      if (!life) return null;
      if (same) {
        await client.query(`UPDATE p3_memories SET stage=$2,standing=$3,deadline=$4,
          evidence=$5,supported_at=$6,source_run=$7,explicit_evidence=$8 WHERE id=$1`,
        [id, life.stage, life.standing, life.deadline, life.evidence, life.supportedAt, life.sourceRun, life.explicitEvidence]);
        return { ok: true };
      }
      if (old && (!learned.explicit || life.supportedAt <= old.supportedAt)) return null;
      if (!old) {
        const victim = capacityVictim(items, projectId);
        if (victim === null) return null;
        if (victim) await archive(client, dir, victim);
      }
    }
    const item = { ...validateMemory(value), projectId, id: id || randomUUID(), revision: (old?.revision ?? 0) + 1 };
    const raw = memoryDocument(item);
    const entries = join(dir, "entries");
    const next = [item, ...items.filter((m) => m.id !== id)];
    const retain = Boolean(old && learned);
    const growth = Buffer.byteLength(raw) + Buffer.byteLength(memoryIndex(next)) -
      await fileSize(join(dir, "MEMORY.md")) -
      (old && !retain ? await fileSize(join(dir, memoryFolder(old), entryName(old))) : 0);
    await allowGrowth(workspace, limit, growth);
    await publishFile(entries, entryName(item), raw);
    const params = [workspace, item.id, item.kind, item.locked, digest(raw), item.revision, life?.sourceRun ?? null];
    const { rows: [saved] } = await client.query(id ? `
      UPDATE p3_memories SET source_run=$7, kind=$3, locked=$4, hash=$5, revision=$6, updated_at=clock_timestamp(),
        previous_hash=CASE WHEN $8 THEN hash END, undo_until=CASE WHEN $8 THEN now()+interval '30 days' END,
        stage='long',deadline=NULL,standing=false,evidence='{}',explicit_evidence='{}',supported_at=NULL
      WHERE workspace_id=$1 AND id=$2 RETURNING updated_at AS "updatedAt"` : `
      INSERT INTO p3_memories(workspace_id,id,kind,locked,hash,revision,source_run,project_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING updated_at AS "updatedAt"`,
    [...params, id ? retain : projectId]);
    if (!saved) throw new RequestError("memoryConflict", 409);
    if (life) await client.query(`UPDATE p3_memories SET stage=$2,standing=$3,deadline=$4,
      evidence=$5,supported_at=$6,explicit_evidence=$7 WHERE id=$1`,
    [item.id, life.stage, life.standing, life.deadline, life.evidence, life.supportedAt, life.explicitEvidence]);
    return { ...item, ...saved, stage: life?.stage ?? "long" };
  });
  if (result) await reconcile(workspace, projectId);
  return result;
}

export async function maintainScope(workspace, projectId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    await client.query("SELECT workbench_scope.purge_archived($1)", [projectId]);
    await client.query(`UPDATE p3_memories SET previous_hash=NULL,undo_until=NULL
      WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND undo_until<=now()`, [workspace, projectId]);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    for (const old of items) if (old.expired && old.stage !== "archived") await archive(client, dir, old);
  });
  await reconcile(workspace, projectId);
}

export const memoryTopic = (project, title) => digest(JSON.stringify([project, title.normalize("NFKC").trim().toLowerCase()]));
async function fence(client, workspace, project, title, permanent) {
  await client.query(`INSERT INTO memory_blocks(workspace_id,topic,permanent) VALUES($1,$2,$3)
    ON CONFLICT(workspace_id,topic) DO UPDATE SET cutoff=clock_timestamp(),permanent=excluded.permanent`,
  [workspace, memoryTopic(project, title), permanent]);
}

export async function manageScope(workspace, input) {
  const project = input?.projectId ?? null;
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    const { items } = await scopeFiles(client, workspace, project);
    if (input?.action === "allow" && typeof input.title === "string" && input.title.trim()) {
      await client.query(`UPDATE memory_blocks SET cutoff=clock_timestamp(),permanent=false
        WHERE workspace_id=$1 AND topic=$2`, [workspace, memoryTopic(project, input.title)]);
      return;
    }
    if (input?.action !== "clear" || !Array.isArray(input.versions) ||
        input.versions.some((v) => !Array.isArray(v) || v.length !== 2 || !uuid.test(v[0]) || !Number.isInteger(v[1]))) {
      throw new RequestError("invalidMemory", 400);
    }
    const versions = new Map(input.versions);
    if (items.length !== versions.size || items.some((m) => m.revision !== versions.get(m.id))) {
      throw new RequestError("memoryConflict", 409);
    }
    await fence(client, workspace, project, "", false);
    await client.query("DELETE FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2", [workspace, project]);
  });
  if (input.action === "clear") await reconcile(workspace, project);
  return { ok: true };
}

export const saveLearnedMemory = (workspace, input, authorize) =>
  changeMemory(workspace, input.id ?? null, { ...input, locked: false }, "learn", authorize, input);
export const saveMemory = (workspace, id, input, authorize) => changeMemory(workspace, id, input, "save", authorize);
export const deleteMemory = (workspace, id, input) => changeMemory(workspace, id, input, "forget");
export function manageMemory(workspace, id, input) {
  if (!["archive", "restore", "undo"].includes(input?.action)) throw new RequestError("invalidMemory", 400);
  return changeMemory(workspace, id, input, input.action);
}

// Query expansion is local. These are retrieval hints, never evidence of
// equivalent statements for merging or overwriting a note.
const relatedTerms = [
  ["值班", "轮班", "排班", "轮值", "on-call", "oncall"],
  ["工单", "缺陷", "故障单", "问题登记", "问题跟踪", "bug", "issue", "ticket"],
  ["发布流程", "出包", "发版", "分支管理", "gitflow", "release"],
  ["截止日期", "到期日", "最后期限", "deadline"],
  ["周报", "每周汇报", "周总结", "weekly report"],
  ["时区", "北京时间", "东八区", "timezone"],
  ["报销", "费用申报", "expense"],
  ["备份", "灾备", "backup"],
  ["回答风格", "回复风格", "行文风格", "答复风格"],
  ["材料", "面料", "材质"],
];
const generalPreference = /回复语言|回答语言|语言偏好|输出格式|回答风格|回复风格|答复风格|称呼|语言习惯|^(?:language|response style|format|output format)$/iu;

export function searchMemories(items, topic, preferences = false) {
  const normalize = (s) => s.normalize("NFKC").toLowerCase();
  const query = normalize(topic.trim());
  const words = new Set(query.match(/[a-z0-9_]+/g));
  for (const match of query.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1]);
  // A generic preference verb alone does not make an unrelated object relevant.
  if (query.length > 2) {
    for (const word of ["喜欢", "偏好", "一般", "通常", "默认", "什么", "之前", "以后", "我的", "约定"]) words.delete(word);
  }
  const aliases = relatedTerms.filter((group) => group.some((term) => query.includes(term)));
  return items.map((item) => {
    const title = normalize(item.title);
    const body = normalize(item.summary + " " + item.content);
    let score = preferences && item.kind === "preference" && generalPreference.test(title) ? 1 : 0;
    for (const group of aliases) {
      if (group.some((term) => title.includes(term))) score += 8;
      else if (group.some((term) => body.includes(term))) score += 3;
    }
    if (query && (title.includes(query) || query.includes(title))) score += 16;
    if (query && body.includes(query)) score += 8;
    for (const word of words) score += title.includes(word) ? 4 : body.includes(word) ? 1 : 0;
    return { item, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).map(({ item }) => item);
}
