import { queueErrors, queueLimit, recordResourceDenial } from "../../resources/limits.js";
import { database, transaction } from "../../database/client.js";
import { requireModel, runtimeConfig } from "../../config/runtime.js";
import { budgetLimitErrors } from "../../usage/limits.js";
import { checkedSkillVersion } from "../../capabilities/skills.js";
import { RequestError } from "../request.js";
import { checkProjectDirectory, getProject, initializeProjectChat } from "../projects/projects.js";
import { storeChatImages } from "./images.js";
import { executionArtifacts, executionOptions } from "../projects/execution.js";
import { approvalModes, defaultApprovalMode } from "./approval-modes.js";

export const activeStatuses = ["queued", "running"];

export async function recentChats(workspaceId, query) {
  const { rows } = await database().query(`
    SELECT s.id, s.title, s.updated_at AS "updatedAt" FROM p1_sessions s
    WHERE s.workspace_id = $1
      AND NOT EXISTS (SELECT FROM p1_runs agent JOIN p2_runs job ON job.execution_id=agent.id WHERE agent.session_id=s.id)
      AND (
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
      (SELECT job.id FROM p1_runs agent JOIN p2_runs job ON job.execution_id=agent.id WHERE agent.session_id=s.id LIMIT 1) AS "automationRunId",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', r.id, 'model', r.model, 'prompt', r.prompt, 'answer', r.answer,
          'thinkingLevel', r.thinking_level, 'thinking', r.thinking, 'usage', r.usage, 'approvalMode', r.approval_mode,
          'workDir', r.work_dir,
          'inputs', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'sha256', a.sha256) ORDER BY i.position)
            FROM unnest(r.input_artifacts) WITH ORDINALITY AS i(id, position) JOIN artifacts a ON a.id=i.id
            WHERE a.workspace_id=s.workspace_id
          ), '[]'::jsonb),
          'images', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', image.id, 'name', image.name) ORDER BY image.position)
            FROM p1_chat_images image WHERE image.run_id=r.id AND image.workspace_id=s.workspace_id
          ), '[]'::jsonb),
          'approval', CASE WHEN r.status = 'running' THEN r.approval - 'saved' END,
          'approvalDecision', r.approval_decision,
          'approvalState', CASE WHEN r.status='running' THEN CASE
            WHEN r.approval_revoked THEN 'toolDisabled'
            WHEN r.approval_decision='approve' OR r.approval_resume IS NOT NULL THEN 'resuming'
            WHEN r.approval IS NOT NULL AND r.approval_decision IS NULL THEN 'waitingApproval' END END,
          'approvalRecords', coalesce((
            SELECT jsonb_agg(coalesce(outcome.payload->'automaticApproval', jsonb_build_object(
              'id', outcome.payload->>'approvalId', 'outcome', outcome.payload->>'approvalOutcome',
              'tool', proposal.payload->'approval'->>'tool',
              'target', coalesce(proposal.payload #>> '{approval,args,name}', proposal.payload #>> '{approval,args,command}')
            )) ORDER BY outcome.seq)
            FROM p1_events outcome
            LEFT JOIN p1_events proposal ON proposal.run_id = outcome.run_id AND proposal.seq < outcome.seq
              AND proposal.payload #>> '{approval,id}' = outcome.payload->>'approvalId'
            WHERE outcome.run_id = r.id AND (outcome.payload ? 'automaticApproval'
              OR (outcome.payload ? 'approvalOutcome' AND proposal.seq IS NOT NULL))
          ), '[]'::jsonb),
          'seq', r.seq, 'status', r.status, 'error', r.error,
          'sandboxState', CASE WHEN r.status = 'running' THEN (
            SELECT e.payload->>'sandboxState' FROM p1_events e
            WHERE e.run_id = r.id AND e.payload ? 'sandboxState' ORDER BY e.seq DESC LIMIT 1
          ) END,
          'artifacts', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'format', a.format, 'size', a.size,
              'sha256', a.sha256, 'sourcePath', a.source_path, 'createdAt', a.created_at) ORDER BY a.position)
            FROM artifacts a WHERE a.run_id = r.id AND a.workspace_id = s.workspace_id
              AND (r.status='completed' OR (r.status='failed' AND r.error=ANY($3::text[])))
          ), '[]'::jsonb)
        ) ORDER BY r.created_at, r.id)
        FROM p1_runs r WHERE r.session_id = s.id
      ), '[]'::jsonb) AS runs
    FROM p1_sessions s WHERE s.id = $1 AND s.workspace_id = $2`, [id, workspaceId, budgetLimitErrors]);
  if (!chat) throw new RequestError("notFound", 404);
  return chat;
}

export async function createRun(workspaceId, { id, runId, model, locale, prompt, skillVersionId, thinkingLevel,
  projectId = null, workDir, artifactIds, approvalMode = defaultApprovalMode, images = [] }) {
  if (!approvalModes.includes(approvalMode)) throw new RequestError("invalidApprovalMode", 400);
  const title = Array.from((prompt || images[0]?.name || "").replace(/\s+/g, " ")).slice(0, 34).join("");
  const options = executionOptions({ workDir, artifactIds });
  const imageBytes = images.reduce((sum, image) => sum + image.bytes.length, 0);
  return transaction(database(), async (client) => {
    const project = projectId ? await getProject(client, workspaceId, projectId) : null;
    const added = await client.query(`
      INSERT INTO p1_sessions(id, workspace_id, title, project_id) VALUES ($1, $2, $3, $4)
      ON CONFLICT DO NOTHING RETURNING id`, [id, workspaceId, title, projectId]);
    const { rows: [session] } = await client.query("SELECT id, project_id FROM p1_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id, workspaceId]);
    if (!session || (projectId && session.project_id !== projectId)) throw new RequestError("notFound", 404);
    const { rows: [existing] } = await client.query("SELECT session_id FROM p1_runs WHERE id = $1", [runId]);
    if (existing) {
      if (existing.session_id !== id) throw new RequestError("notFound", 404);
      return { id, runId };
    }

    const active = await client.query("SELECT id FROM p1_runs WHERE session_id = $1 AND status IN ('queued', 'running')", [id]);
    if (active.rowCount) throw new RequestError("busy", 409);
    if ((await client.query(`
      SELECT FROM p1_runs agent JOIN p2_runs job ON job.execution_id=agent.id WHERE agent.session_id=$1 LIMIT 1`, [id])).rowCount) {
      throw new RequestError("automationReadOnly", 409);
    }
    const boundProject = session.project_id && (project ?? await getProject(client, workspaceId, session.project_id));
    await executionArtifacts(workspaceId, session.project_id, options.artifactIds, client);
    const config = await runtimeConfig(client);
    requireModel(config, model);
    if (images.length) {
      const { rows: [{ bindings }] } = await client.query("SELECT workbench_scope.model_binding_status() AS bindings");
      if (bindings[model] !== true) throw new RequestError("modelCredentialUnavailable", 503);
    }
    const skill = await checkedSkillVersion(client, workspaceId, skillVersionId, config);
    const denied = await queueLimit(client);
    if (denied) throw new RequestError(denied, 429);
    if (added.rowCount && project) {
      await checkProjectDirectory(project, null, options.workDir);
      await initializeProjectChat(client, project, id, imageBytes);
    }
    await checkProjectDirectory(boundProject, id, options.workDir);
    const inserted = await client.query(`
      INSERT INTO p1_runs(id, session_id, model, locale, prompt, skill_version_id, workspace_id, thinking_level, work_dir, input_artifacts, approval_mode)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (id) DO NOTHING`,
    [runId, id, model, locale, prompt, skill, workspaceId, thinkingLevel ?? null, options.workDir, options.artifactIds, approvalMode]);
    if (!inserted.rowCount) throw new RequestError("notFound", 404);
    if (images.length) await storeChatImages(client, workspaceId, runId, images, imageBytes);
    await client.query("UPDATE p1_sessions SET updated_at = clock_timestamp() WHERE id = $1", [id]);
    return { id, runId };
  }).catch(async (error) => {
    if (queueErrors.includes(error.message)) await recordResourceDenial(database(), "chat", runId, error.message);
    throw error;
  });
}

export async function cancelRun(workspaceId, runId) {
  const result = await database().query(
    "UPDATE p1_runs SET cancel_requested = true WHERE id = $1 AND workspace_id = $2",
    [runId, workspaceId],
  );
  if (!result.rowCount) throw new RequestError("notFound", 404);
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

export async function appendRunEvent(client, runId, payload, { status, error, unlessCancelled = false } = {}) {
  const { rows: [run] } = await client.query(`
    WITH changed AS (
      UPDATE p1_runs SET seq = seq + 1, answer = coalesce($9, answer) || $2, thinking = coalesce($10, thinking) || $3,
        usage = coalesce($4, usage), status = coalesce($5, status), error = coalesce($6, error)
      WHERE id = $1 AND status IN ('queued', 'running')
        AND (NOT $8 OR NOT cancel_requested)
      RETURNING id, seq, workspace_id
    )
    INSERT INTO p1_events(run_id, seq, payload, workspace_id)
    SELECT id, seq, $7, workspace_id FROM changed RETURNING seq`,
  [runId, payload.delta ?? "", payload.thinkingDelta ?? "", payload.usage ?? null,
    status ?? null, error ?? null, JSON.stringify(payload), unlessCancelled,
    payload.resetOutput?.answer ?? null, payload.resetOutput?.thinking ?? null]);
  if (!run && !unlessCancelled) throw new Error("Cannot append to inactive run");
  return Boolean(run);
}
