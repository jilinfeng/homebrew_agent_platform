import { database, databaseScope, transaction } from "../../database/client.js";
import { checkedSkillVersion } from "../../capabilities/skills.js";
import { RequestError, uuid } from "../request.js";
import { getProject, initializeProjectChat } from "../projects/projects.js";

export const activeStatuses = ["queued", "running"];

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
    SELECT s.id, s.title, s.updated_at AS "updatedAt", s.project_id AS "projectId",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', r.id, 'model', r.model, 'prompt', r.prompt, 'answer', r.answer,
          'thinkingLevel', r.thinking_level, 'thinking', r.thinking, 'usage', r.usage,
          'approval', CASE WHEN r.status = 'running' THEN r.approval - 'saved' END,
          'approvalDecision', r.approval_decision,
          'approvalRecords', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'id', outcome.payload->>'approvalId', 'outcome', outcome.payload->>'approvalOutcome',
              'tool', proposal.payload->'approval'->>'tool',
              'target', coalesce(proposal.payload #>> '{approval,args,name}', proposal.payload #>> '{approval,args,command}')
            ) ORDER BY outcome.seq)
            FROM p1_events outcome
            JOIN p1_events proposal ON proposal.run_id = outcome.run_id AND proposal.seq < outcome.seq
              AND proposal.payload #>> '{approval,id}' = outcome.payload->>'approvalId'
            WHERE outcome.run_id = r.id AND outcome.payload ? 'approvalOutcome'
          ), '[]'::jsonb),
          'canDecide', coalesce(r.actor_id = workbench_scope.actor(), false),
          'seq', r.seq, 'status', r.status, 'error', r.error,
          'sandboxState', CASE WHEN r.status = 'running' THEN (
            SELECT e.payload->>'sandboxState' FROM p1_events e
            WHERE e.run_id = r.id AND e.payload ? 'sandboxState' ORDER BY e.seq DESC LIMIT 1
          ) END,
          'canCancel', coalesce(r.actor_id = workbench_scope.actor() OR (SELECT workbench_scope.actor_role()) IN ('owner', 'admin'), false),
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

export async function createRun(workspaceId, { id, runId, model, locale, prompt, skillVersionId, thinkingLevel, projectId = null }) {
  const title = Array.from(prompt.replace(/\s+/g, " ")).slice(0, 34).join("");
  return transaction(database(), async (client) => {
    const project = projectId ? await getProject(client, workspaceId, projectId) : null;
    const added = await client.query(`
      INSERT INTO p1_sessions(id, workspace_id, title, project_id) VALUES ($1, $2, $3, $4)
      ON CONFLICT DO NOTHING RETURNING id`, [id, workspaceId, title, projectId]);
    const { rows: [session] } = await client.query("SELECT id, project_id FROM p1_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id, workspaceId]);
    if (!session || (projectId && session.project_id !== projectId)) throw new RequestError("notFound", 404);
    if (added.rowCount && project) await initializeProjectChat(client, project, id);

    const { rows: [existing] } = await client.query("SELECT session_id FROM p1_runs WHERE id = $1", [runId]);
    if (existing) {
      if (existing.session_id !== id) throw new RequestError("notFound", 404);
      return { id, runId };
    }

    const active = await client.query("SELECT id FROM p1_runs WHERE session_id = $1 AND status IN ('queued', 'running')", [id]);
    if (active.rowCount) throw new RequestError("busy", 409);
    const skill = await checkedSkillVersion(client, workspaceId, skillVersionId);
    const inserted = await client.query(`
      INSERT INTO p1_runs(id, session_id, model, locale, prompt, skill_version_id, workspace_id, actor_id, thinking_level)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (id) DO NOTHING`,
    [runId, id, model, locale, prompt, skill, workspaceId, databaseScope()?.userId ?? null, thinkingLevel ?? null]);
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
      INSERT INTO p1_runs(id, session_id, model, locale, prompt, answer, status, created_at, workspace_id)
      SELECT gen_random_uuid(), $1, 'qwen', 'zh-CN', t.prompt, t.answer, 'completed',
        $2::timestamptz - (cardinality($3::text[]) - t.position) * interval '1 millisecond', $5
      FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t(prompt, answer, position)`,
    [chat.id, updatedAt, turns.map(({ prompt }) => prompt), turns.map(({ answer }) => answer), workspaceId]);
  });
}

export async function cancelRun(workspaceId, runId) {
  const { rows: [{ visible, changed }] } = await database().query(`
    WITH target AS (
      SELECT id, actor_id FROM p1_runs WHERE id = $1 AND workspace_id = $2
    ), cancelled AS (
      UPDATE p1_runs r SET cancel_requested = true FROM target
      WHERE r.id = target.id
        AND (workbench_scope.actor_role() IN ('owner', 'admin') OR target.actor_id = workbench_scope.actor())
      RETURNING r.id
    )
    SELECT EXISTS(SELECT FROM target) AS visible, EXISTS(SELECT FROM cancelled) AS changed`, [runId, workspaceId]);
  if (!visible) throw new RequestError("notFound", 404);
  if (!changed) throw new RequestError("forbidden", 403);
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

export async function appendRunEvent(client, runId, payload, { status, error, requireActiveActor = false } = {}) {
  const { rows: [run] } = await client.query(`
    WITH changed AS (
      UPDATE p1_runs SET seq = seq + 1, answer = coalesce($9, answer) || $2, thinking = coalesce($10, thinking) || $3,
        usage = coalesce($4, usage), status = coalesce($5, status), error = coalesce($6, error)
      WHERE id = $1 AND status IN ('queued', 'running')
        AND (NOT $8 OR (NOT cancel_requested AND workbench_scope.run_allowed(actor_id)))
      RETURNING id, seq, workspace_id
    )
    INSERT INTO p1_events(run_id, seq, payload, workspace_id)
    SELECT id, seq, $7, workspace_id FROM changed RETURNING seq`,
  [runId, payload.delta ?? "", payload.thinkingDelta ?? "", payload.usage ?? null,
    status ?? null, error ?? null, JSON.stringify(payload), requireActiveActor,
    payload.resetOutput?.answer ?? null, payload.resetOutput?.thinking ?? null]);
  if (!run && !requireActiveActor) throw new Error("Cannot append to inactive run");
  return Boolean(run);
}
