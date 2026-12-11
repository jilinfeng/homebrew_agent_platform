import { queueErrors, queueLimit, recordResourceDenial } from "../resources/limits.js";
import { randomUUID } from "node:crypto";
import { database, transaction, withDatabaseScope } from "../database/client.js";
import { models } from "../agent-runtime/model-options.js";
import { RequestError, uuid } from "../workbench/request.js";
import { automationQueue, queueConnection, runQueue, triggerQueue } from "./queue.js";
import { checkedSkillVersion } from "../capabilities/skills.js";
import { scriptSettings, validateScriptRequest } from "../capabilities/scripts.js";
import { cronOccurrence } from "./cron.js";
import { checkProjectDirectory, getProject } from "../workbench/projects/projects.js";
import { executionArtifacts, executionOptions } from "../workbench/projects/execution.js";
import { requireModel, runtimeConfig } from "../config/runtime.js";
import { budgetLimitErrors } from "../usage/limits.js";

const maxDelayMs = 90000;
const taskColumns = "id, title, topic, model, kind, timezone, fire_at, cron, status, ops_paused, created_at, skill_version_id, script_id, script_input, project_id, work_dir, input_artifacts";
const runColumns = "id, task_id, chat_id, title, model, source, status, scheduled_for, error, sources, created_at, started_at, finished_at, script_id, script_exit_code, execution_id, project_id, work_dir, input_artifacts";

function checkedText(value, max, optional = false) {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || value.length > max || (!optional && !value.trim())) {
    throw new RequestError("invalidTask", 400);
  }
  return value.trim();
}

export function checkedId(value) {
  if (typeof value !== "string" || !uuid.test(value)) throw new RequestError("invalidTask", 400);
  return value.toLowerCase();
}

async function parseTask(input, queue) {
  const id = checkedId(input?.id);
  const title = checkedText(input.title, 100);
  const topic = checkedText(input.topic, 1000, true);
  const { model, kind } = input;
  if (!models.includes(model) || !["manual", "once", "cron"].includes(kind)) {
    throw new RequestError("invalidTask", 400);
  }
  const timezone = checkedText(input.timezone ?? "Asia/Shanghai", 100);
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new RequestError("invalidTimezone", 400);
  }
  let fireAt = null;
  let cron = null;
  if (kind === "once") {
    if (typeof input.fireAt !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(input.fireAt)) {
      throw new RequestError("invalidScheduleTime", 400);
    }
    fireAt = new Date(input.fireAt);
    if (!Number.isFinite(fireAt.getTime()) || fireAt.getTime() <= Date.now()) {
      throw new RequestError("invalidScheduleTime", 400);
    }
  }
  if (kind === "cron") {
    cron = checkedText(input.cron, 100);
    try {
      if (cron.split(/\s+/).length !== 5) throw new Error();
      queue.previewSchedule(cron, { tz: timezone, count: 1, from: new Date() });
    } catch {
      throw new RequestError("invalidCron", 400);
    }
  }
  return { id, title, topic, model, kind, timezone, fireAt, cron };
}

async function scheduleOneTimeTask(queue, connection, task) {
  const delivery = await queue.send(triggerQueue, { taskId: task.id, revision: task.revision }, {
    ...queueConnection(connection), startAfter: task.fire_at,
  });
  if (!delivery) throw new Error("Could not enqueue a one-time trigger");
}

async function lockedTask(client, workspaceId, taskId) {
  const { rows: [task] } = await client.query(
    "SELECT * FROM p2_tasks WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [taskId, workspaceId],
  );
  if (!task) throw new RequestError("notFound", 404);
  return task;
}

async function taskExecution(client, workspaceId, input, scriptId) {
  const projectId = input.projectId == null ? null : checkedId(input.projectId);
  const { workDir, artifactIds } = executionOptions(input);
  if (scriptId && (projectId || workDir || artifactIds.length)) throw new RequestError("invalidTask", 400);
  const project = projectId && await getProject(client, workspaceId, projectId);
  await checkProjectDirectory(project, null, workDir);
  await executionArtifacts(workspaceId, projectId, artifactIds, client);
  return { projectId, workDir, artifactIds };
}

export async function configureTaskExecution(workspaceId, taskId, input) {
  return transaction(database(), async (client) => {
    const task = await lockedTask(client, workspaceId, taskId);
    if (!input || typeof input !== "object" || Array.isArray(input) || task.script_id) throw new RequestError("invalidTask", 400);
    const { projectId, workDir, artifactIds } = await taskExecution(client, workspaceId, input, task.script_id);
    await client.query("UPDATE p2_tasks SET project_id=$2, work_dir=$3, input_artifacts=$4 WHERE id=$1",
      [taskId, projectId, workDir, artifactIds]);
    return { id: taskId };
  });
}

export async function createTask(workspaceId, input) {
  const queue = await automationQueue();
  const id = checkedId(input?.id);
  return transaction(database(), async (client) => {
    const { rows: [prior] } = await client.query("SELECT workspace_id FROM p2_tasks WHERE id = $1", [id]);
    if (prior) {
      if (prior.workspace_id !== workspaceId) throw new RequestError("notFound", 404);
      return { id };
    }
    const draft = await parseTask(input, queue);
    const { scriptId, scriptInput } = validateScriptRequest(input);
    const config = await runtimeConfig(client);
    if (!scriptId) requireModel(config, draft.model);
    const skill = await checkedSkillVersion(client, workspaceId, input.skillVersionId, config);
    if (scriptId && !(await scriptSettings()).length) throw new RequestError("scriptUnavailable", 409);
    if (scriptId && skill) throw new RequestError("invalidTask", 400);
    const { projectId, workDir, artifactIds } = await taskExecution(client, workspaceId, input, scriptId);
    const { rows: [task] } = await client.query(`
      INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, fire_at, cron, skill_version_id,
        script_id, script_input, project_id, work_dir, input_artifacts)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      ON CONFLICT (id) DO NOTHING RETURNING *
    `, [draft.id, workspaceId, draft.title, draft.topic, draft.model, draft.kind, draft.timezone, draft.fireAt,
      draft.cron, skill, scriptId, scriptInput, projectId, workDir, artifactIds]);
    if (!task) await lockedTask(client, workspaceId, draft.id);
    else if (task.kind === "once") await scheduleOneTimeTask(queue, client, task);
    return { id: draft.id };
  });
}

async function insertRun(queue, client, row) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421808))", [row.id]);
  const { rows: [prior] } = await client.query(
    "SELECT workspace_id, task_id, chat_id, source FROM p2_runs WHERE id = $1", [row.id],
  );
  if (prior) {
    if (prior.workspace_id !== row.workspaceId) throw new RequestError("notFound", 404);
    if (prior.task_id !== (row.taskId ?? null) || prior.chat_id !== (row.chatId ?? null) || prior.source !== row.source) {
      throw new RequestError("invalidTask", 409);
    }
    return { id: row.id };
  }
  const denied = row.status !== "skipped" && await queueLimit(client);
  if (denied && !["once", "cron"].includes(row.source)) throw new RequestError(denied, 429);
  const status = denied ? "failed" : row.status ?? "queued";
  const inserted = await client.query(`
    INSERT INTO p2_runs(id, workspace_id, task_id, chat_id, title, topic, model, source, scheduled_for, status,
      finished_at, skill_version_id, script_id, script_input, project_id, work_dir, input_artifacts, error)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
      CASE WHEN $10 IN ('skipped','failed') THEN clock_timestamp() END, $11, $12, $13, $14, $15, $16, $17)
    ON CONFLICT (id) DO NOTHING
  `, [row.id, row.workspaceId, row.taskId ?? null, row.chatId ?? null, row.title, row.topic,
    row.model, row.source, row.scheduledFor ?? null, status, row.skillVersionId ?? null, row.scriptId ?? null,
    row.scriptInput ?? null, row.projectId ?? null, row.workDir ?? "", row.artifactIds ?? [], denied || null]);
  if (!inserted.rowCount) throw new RequestError("notFound", 404);
  if (status === "queued") {
    const delivery = await queue.send(runQueue, { runId: row.id }, { id: row.id, ...queueConnection(client) });
    if (!delivery) throw new Error("Could not enqueue the briefing");
  }
  return { id: row.id };
}

function taskRun(task, values) {
  return {
    workspaceId: task.workspace_id, taskId: task.id, title: task.title, topic: task.topic, model: task.model,
    skillVersionId: task.skill_version_id, scriptId: task.script_id, scriptInput: task.script_input,
    projectId: task.project_id, workDir: task.work_dir, artifactIds: task.input_artifacts,
    ...values,
  };
}

export async function runTaskNow(workspaceId, taskId, requestId) {
  const queue = await automationQueue();
  return transaction(database(), async (client) => {
    const task = await lockedTask(client, workspaceId, taskId);
    return insertRun(queue, client, taskRun(task, { id: checkedId(requestId), source: "manual" }));
  }).catch(async (error) => {
    if (queueErrors.includes(error.message)) await recordResourceDenial(database(), "automation", checkedId(requestId), error.message);
    throw error;
  });
}

export async function runBriefingFromChat(workspaceId, input) {
  const id = checkedId(input?.id);
  const model = input.model;
  if (!models.includes(model)) throw new RequestError("invalidTask", 400);
  const topic = checkedText(input.topic, 1000, true);
  const chatId = input.chatId == null ? null : checkedId(input.chatId);
  const queue = await automationQueue();
  return transaction(database(), async (client) => {
    if (chatId) {
      const chat = await client.query("SELECT id FROM p1_sessions WHERE id = $1 AND workspace_id = $2", [chatId, workspaceId]);
      if (!chat.rowCount) throw new RequestError("notFound", 404);
    }
    const { rows: [prior] } = await client.query(`
      SELECT id FROM p2_runs WHERE id = $1 AND workspace_id = $2 AND source = 'chat' AND chat_id IS NOT DISTINCT FROM $3
    `, [id, workspaceId, chatId]);
    if (prior) return { id };
    const config = await runtimeConfig(client);
    requireModel(config, model);
    const skillVersionId = await checkedSkillVersion(client, workspaceId, input.skillVersionId, config);
    return insertRun(queue, client, {
      id, workspaceId, chatId, skillVersionId, title: Array.from(topic).slice(0, 60).join("") || "每日简报", model, topic, source: "chat",
    });
  }).catch(async (error) => {
    if (queueErrors.includes(error.message)) await recordResourceDenial(database(), "automation", id, error.message);
    throw error;
  });
}

export async function setTaskPaused(workspaceId, taskId, paused) {
  const queue = await automationQueue();
  return transaction(database(), async (client) => {
    const task = await lockedTask(client, workspaceId, taskId);
    const status = paused ? "paused" : "active";
    if (task.status === status) return { status };
    if (task.status === "finished" || task.kind === "manual") throw new RequestError("invalidTask", 409);
    const missed = !paused && task.kind === "once" && task.fire_at.getTime() <= Date.now();
    const { rows: [updated] } = await client.query(`
      UPDATE p2_tasks SET status = $2, revision = revision + 1, cron_after = clock_timestamp()
      WHERE id = $1 RETURNING *
    `, [taskId, missed ? "finished" : status]);
    if (missed) {
      await insertRun(queue, client, taskRun(task, { id: randomUUID(), source: "once", scheduledFor: task.fire_at, status: "skipped" }));
    } else if (!paused && task.kind === "once") {
      await scheduleOneTimeTask(queue, client, updated);
    }
    return { status: updated.status };
  });
}

async function forScheduledTasks(kind, cutoff, target, operation) {
  const { rows } = await database().query("SELECT * FROM workbench_scope.task_candidates($1, $2, $3)", [kind, cutoff, target]);
  for (const { id, workspace_id: workspaceId } of rows) {
    await withDatabaseScope({ workspaceId }, () => transaction(database(), async (client) => {
      const { rows: [task] } = await client.query(`
        SELECT * FROM p2_tasks WHERE id = $1 AND workspace_id = $2 AND kind = $3 AND status = 'active' AND NOT ops_paused
        FOR UPDATE`, [id, workspaceId, kind]);
      if (task) await operation(client, task);
    }));
  }
}

export async function dispatchScheduledTask(queue, job) {
  await forScheduledTasks("once", null, job.data.taskId, async (client, task) => {
    if (task.revision !== job.data.revision) return;
    const scheduledFor = task.fire_at;
    const skipped = Date.now() - scheduledFor.getTime() > maxDelayMs;
    await insertRun(queue, client, taskRun(task, {
      id: job.id, source: "once", scheduledFor, status: skipped ? "skipped" : "queued",
    }));
    await client.query("UPDATE p2_tasks SET status = 'finished' WHERE id = $1", [task.id]);
  });
}

export async function dispatchCronTasks(queue, observedAt, now) {
  await forScheduledTasks("cron", now, null, async (client, task) => {
    const scheduledFor = cronOccurrence(queue, task, observedAt, now);
    if (!scheduledFor) return;
    await insertRun(queue, client, taskRun(task, { id: randomUUID(), source: "cron", scheduledFor }));
    await client.query("UPDATE p2_tasks SET cron_after = $2 WHERE id = $1", [task.id, scheduledFor]);
  });
}

export async function skipOverdueOneTimeTasks(queue) {
  const cutoff = new Date(Date.now() - maxDelayMs);
  await forScheduledTasks("once", cutoff, null, async (client, task) => {
    if (task.fire_at >= cutoff) return;
    await insertRun(queue, client, taskRun(task, { id: randomUUID(), source: "once", scheduledFor: task.fire_at, status: "skipped" }));
    await client.query("UPDATE p2_tasks SET status = 'finished' WHERE id = $1", [task.id]);
  });
}

export async function automationHistory(workspaceId, runId = null) {
  const pool = database();
  const [tasks, runs] = await Promise.all([
    runId ? { rows: [] } : pool.query(`SELECT ${taskColumns}, coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',a.id,'name',a.name,'sha256',a.sha256) ORDER BY i.position)
      FROM unnest(p.input_artifacts) WITH ORDINALITY AS i(id,position) JOIN artifacts a ON a.id=i.id
      WHERE a.workspace_id=p.workspace_id
    ), '[]'::jsonb) AS inputs FROM p2_tasks p WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 100`, [workspaceId]),
    pool.query(`
      SELECT ${runColumns}, (SELECT session_id FROM p1_runs WHERE id=r.execution_id) AS execution_session,
        (SELECT CASE WHEN approval_revoked AND status='running' THEN 'toolDisabled'
          WHEN approval_executing OR approval_decision='approve' OR approval_resume IS NOT NULL THEN 'resuming'
          WHEN approval IS NOT NULL AND approval_decision IS NULL THEN 'waitingApproval' END
          FROM p1_runs WHERE id=r.execution_id) AS approval_state,
        coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'format', a.format, 'size', a.size,
          'sha256', a.sha256, 'sourcePath', a.source_path, 'createdAt', a.created_at) ORDER BY a.position)
        FROM artifacts a WHERE (a.automation_run_id = r.id OR a.run_id=r.execution_id)
          AND (r.status='completed' OR (r.status='failed' AND r.error=ANY($2::text[])))
      ), '[]'::jsonb) AS artifacts
      FROM p2_runs r WHERE r.workspace_id = $1 AND ($3::uuid IS NULL OR r.id=$3)
      ORDER BY r.created_at DESC LIMIT 100
    `, [workspaceId, budgetLimitErrors, runId]),
  ]);
  if (runId && !runs.rows.length) throw new RequestError("notFound", 404);
  return { tasks: tasks.rows, runs: runs.rows };
}

export async function cancelAutomationRun(workspaceId, id) {
  return transaction(database(), async (client) => {
    const { rows: [execution] } = await client.query(
      "SELECT execution_id FROM p2_runs WHERE id=$1 AND workspace_id=$2", [id, workspaceId]);
    if (execution?.execution_id) {
      const result = await client.query(`
        UPDATE p1_runs SET cancel_requested=true WHERE id=$1 AND status IN ('queued','running')`, [execution.execution_id]);
      if (result.rowCount) return { status: "cancelling" };
    }
    const { rows: [run] } = await client.query(
      "SELECT status, execution_id FROM p2_runs WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id, workspaceId],
    );
    if (!run) throw new RequestError("notFound", 404);
    if (run.execution_id && !execution?.execution_id) return { retry: true };
    if (run.status === "queued") {
      await client.query(`
        UPDATE p2_runs SET status = 'cancelled', error = 'stopped', cancel_requested = true, finished_at = clock_timestamp() WHERE id = $1
      `, [id]);
      return { status: "cancelled" };
    }
    if (run.status === "running") {
      await client.query("UPDATE p2_runs SET cancel_requested = true WHERE id = $1", [id]);
      return { status: "cancelling" };
    }
    if (run.status === "cancelled") return { status: "cancelled" };
    throw new RequestError("runAlreadySettled", 409);
  }).then((result) => result.retry ? cancelAutomationRun(workspaceId, id) : result);
}
