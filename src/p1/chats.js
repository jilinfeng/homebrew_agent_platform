import { database, transaction } from "./database.js";
import { checkedSkillVersion } from "../p3/skills.js";

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const models = ["deepseek", "glm", "qwen"];
export const activeStatuses = ["queued", "running"];

export class RequestError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

export async function personalWorkspace(userId) {
  const pool = database();
  const query = `
    SELECT w.id FROM p1_workspaces w JOIN p1_tenants t ON t.id = w.tenant_id
    WHERE t.owner_id = $1`;
  const existing = await pool.query(query, [userId]);
  if (existing.rowCount) return existing.rows[0].id;
  return transaction(pool, async (client) => {
    const { rows: [tenant] } = await client.query(`
      INSERT INTO p1_tenants (owner_id) VALUES ($1)
      ON CONFLICT (owner_id) DO UPDATE SET owner_id = EXCLUDED.owner_id
      RETURNING id`, [userId]);
    await client.query("INSERT INTO p1_workspaces (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING", [tenant.id]);
    const { rows: [workspace] } = await client.query(query, [userId]);
    return workspace.id;
  });
}

export async function recentChats(workspaceId, query) {
  const { rows } = await database().query(`
    SELECT s.id, s.title, s.updated_at AS "updatedAt" FROM p1_sessions s
    WHERE s.workspace_id = $1 AND (
      $2 = '' OR strpos(lower(s.title), lower($2)) > 0 OR EXISTS (
        SELECT 1 FROM p1_runs r WHERE r.session_id = s.id AND (
          strpos(lower(r.prompt), lower($2)) > 0 OR strpos(lower(r.answer), lower($2)) > 0
        )
      )
    ) ORDER BY s.updated_at DESC, s.id LIMIT 100`, [workspaceId, query]);
  return rows;
}

export async function chatHistory(workspaceId, id) {
  const { rows: [chat] } = await database().query(`
    SELECT s.id, s.title, s.updated_at AS "updatedAt",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', r.id, 'model', r.model, 'prompt', r.prompt, 'answer', r.answer,
          'seq', r.seq, 'status', r.status, 'error', r.error,
          'artifacts', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'format', a.format, 'size', a.size) ORDER BY a.position)
            FROM artifacts a WHERE a.run_id = r.id AND a.workspace_id = s.workspace_id AND r.status = 'completed'
          ), '[]'::jsonb)
        ) ORDER BY r.created_at, r.id)
        FROM p1_runs r WHERE r.session_id = s.id
      ), '[]'::jsonb) AS runs
    FROM p1_sessions s WHERE s.id = $1 AND s.workspace_id = $2`, [id, workspaceId]);
  if (!chat) throw new RequestError("notFound", 404);
  return chat;
}

export async function createRun(workspaceId, { id, runId, model, locale, prompt, skillVersionId }) {
  const title = Array.from(prompt.replace(/\s+/g, " ")).slice(0, 34).join("");
  return transaction(database(), async (client) => {
    await client.query(`
      INSERT INTO p1_sessions(id, workspace_id, title) VALUES ($1, $2, $3)
      ON CONFLICT DO NOTHING`, [id, workspaceId, title]);
    const session = await client.query("SELECT id FROM p1_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id, workspaceId]);
    if (!session.rowCount) throw new RequestError("notFound", 404);

    const { rows: [existing] } = await client.query("SELECT session_id FROM p1_runs WHERE id = $1", [runId]);
    if (existing) {
      if (existing.session_id !== id) throw new RequestError("notFound", 404);
      return { id, runId };
    }

    const active = await client.query("SELECT id FROM p1_runs WHERE session_id = $1 AND status IN ('queued', 'running')", [id]);
    if (active.rowCount) throw new RequestError("busy", 409);
    const skill = await checkedSkillVersion(client, workspaceId, skillVersionId);
    const inserted = await client.query(`
      INSERT INTO p1_runs(id, session_id, model, locale, prompt, skill_version_id) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (id) DO NOTHING`, [runId, id, model, locale, prompt, skill]);
    if (!inserted.rowCount) throw new RequestError("notFound", 404);
    await client.query("UPDATE p1_sessions SET updated_at = clock_timestamp() WHERE id = $1", [id]);
    return { id, runId };
  });
}

export async function importPreviewChat(workspaceId, input) {
  if (typeof input?.id !== "string" || !uuid.test(input.id) ||
      !Array.isArray(input.messages) || input.messages.length > 200) {
    throw new RequestError("invalidMessage", 400);
  }
  const turns = [];
  for (const message of input.messages) {
    if (typeof message?.text !== "string" || message.text.length > 12000) {
      throw new RequestError("invalidMessage", 400);
    }
    if (message.role === "user" && message.text.trim()) {
      turns.push({ prompt: message.text, answer: "" });
    } else if (message.role === "assistant" && turns.length) {
      turns.at(-1).answer = message.text;
    }
  }
  if (!turns.length) throw new RequestError("invalidMessage", 400);
  const title = Array.from(turns[0].prompt.replace(/\s+/g, " ")).slice(0, 34).join("");
  const updatedAt = new Date(Math.min(Date.parse(input.updatedAt) || Date.now(), Date.now()));
  return transaction(database(), async (client) => {
    const { rows: [chat] } = await client.query(`
      INSERT INTO p1_sessions(id, workspace_id, preview_id, title, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
    [workspaceId, input.id, title, updatedAt]);
    if (!chat) return;
    await client.query(`
      INSERT INTO p1_runs(id, session_id, model, locale, prompt, answer, status, created_at)
      SELECT gen_random_uuid(), $1, 'qwen', 'zh-CN', t.prompt, t.answer, 'completed',
        $2::timestamptz - (cardinality($3::text[]) - t.position) * interval '1 millisecond'
      FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t(prompt, answer, position)`,
    [chat.id, updatedAt, turns.map(({ prompt }) => prompt), turns.map(({ answer }) => answer)]);
  });
}

export async function cancelRun(workspaceId, runId) {
  const { rowCount } = await database().query(`
    UPDATE p1_runs r SET cancel_requested = true
    FROM p1_sessions s
    WHERE r.id = $1 AND r.session_id = s.id AND s.workspace_id = $2`, [runId, workspaceId]);
  if (!rowCount) throw new RequestError("notFound", 404);
}

export async function eventsPage(workspaceId, runId, after) {
  const { rows: [run] } = await database().query(`
    SELECT r.status, r.seq, coalesce((
      SELECT jsonb_agg(to_jsonb(e) - 'run_id' ORDER BY e.seq)
      FROM (
        SELECT seq, payload FROM p1_events WHERE run_id = r.id AND seq > $3 ORDER BY seq LIMIT 100
      ) e
    ), '[]'::jsonb) AS events
    FROM p1_runs r JOIN p1_sessions s ON s.id = r.session_id
    WHERE r.id = $1 AND s.workspace_id = $2`, [runId, workspaceId, after]);
  if (!run) throw new RequestError("notFound", 404);
  return run;
}

export async function appendRunEvent(client, runId, payload, { status, error } = {}) {
  const { rows: [run] } = await client.query(`
    WITH changed AS (
      UPDATE p1_runs SET seq = seq + 1, answer = answer || $2,
        status = coalesce($3, status), error = coalesce($4, error)
      WHERE id = $1 AND status IN ('queued', 'running') RETURNING id, seq
    )
    INSERT INTO p1_events(run_id, seq, payload)
    SELECT id, seq, $5 FROM changed RETURNING seq`,
  [runId, payload.delta ?? "", status ?? null, error ?? null, JSON.stringify(payload)]);
  if (!run) throw new Error("Cannot append to inactive run");
}
