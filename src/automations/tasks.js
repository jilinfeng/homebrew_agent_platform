import { randomUUID } from "node:crypto";
import { database, databaseScope, transaction, withDatabaseScope } from "../database/client.js";
import { models } from "../agent-runtime/model-options.js";
import { RequestError, uuid } from "../workbench/request.js";
import { automationQueue, queueConnection, runQueue, triggerQueue } from "./queue.js";
import { checkedSkillVersion } from "../capabilities/skills.js";
import { scriptSettings, validateScriptRequest } from "../capabilities/scripts.js";
import { cronOccurrence } from "./cron.js";

const maxDelayMs = 90000;
const taskColumns = "id, title, topic, model, kind, timezone, fire_at, cron, status, created_at, skill_version_id, script_id, script_input";
const runColumns = "id, task_id, chat_id, title, model, source, status, scheduled_for, error, sources, created_at, started_at, finished_at, script_id, script_exit_code";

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
    const skill = await checkedSkillVersion(client, workspaceId, input.skillVersionId);
    const { scriptId, scriptInput } = validateScriptRequest(input);
    if (scriptId && !(await scriptSettings()).length) throw new RequestError("scriptUnavailable", 409);
    if (scriptId && skill) throw new RequestError("invalidTask", 400);
    const { rows: [task] } = await client.query(`
      INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, fire_at, cron, skill_version_id, script_id, script_input)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (id) DO NOTHING RETURNING *
    `, [draft.id, workspaceId, draft.title, draft.topic, draft.model, draft.kind, draft.timezone, draft.fireAt, draft.cron, skill, scriptId, scriptInput]);
    if (!task) await lockedTask(client, workspaceId, draft.id);
    else if (task.kind === "once") await scheduleOneTimeTask(queue, client, task);
    return { id: draft.id };
  });
}

async function insertRun(queue, client, row) {
  const { rows: [run] } = await client.query(`
    INSERT INTO p2_runs(id, workspace_id, task_id, chat_id, title, topic, model, source, scheduled_for, status, finished_at, skill_version_id, script_id, script_input, actor_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
      CASE WHEN $10 = 'skipped' THEN clock_timestamp() END, $11, $12, $13, $14)
    ON CONFLICT (id) DO NOTHING RETURNING id
  `, [row.id, row.workspaceId, row.taskId ?? null, row.chatId ?? null, row.title, row.topic,
    row.model, row.source, row.scheduledFor ?? null, row.status ?? "queued", row.skillVersionId ?? null, row.scriptId ?? null, row.scriptInput ?? null, row.actorId ?? null]);
  if (!run) {
    const { rows: [prior] } = await client.query(
      "SELECT workspace_id, task_id, chat_id, source FROM p2_runs WHERE id = $1", [row.id],
    );
    if (prior?.workspace_id !== row.workspaceId) throw new RequestError("notFound", 404);
    if (prior.task_id !== (row.taskId ?? null) || prior.chat_id !== (row.chatId ?? null) || prior.source !== row.source) {
      throw new RequestError("invalidTask", 409);
    }
  } else if (row.status !== "skipped") {
    const delivery = await queue.send(runQueue, { runId: row.id }, { id: row.id, ...queueConnection(client) });
    if (!delivery) throw new Error("Could not enqueue the briefing");
  }
  return { id: row.id };
}

function taskRun(task, values) {
  return {
    workspaceId: task.workspace_id, taskId: task.id, title: task.title, topic: task.topic, model: task.model,
    skillVersionId: task.skill_version_id, scriptId: task.script_id, scriptInput: task.script_input,
    ...values,
  };
}

export async function runTaskNow(workspaceId, taskId, requestId) {
  const queue = await automationQueue();
  return transaction(database(), async (client) => {
    const task = await lockedTask(client, workspaceId, taskId);
    return insertRun(queue, client, taskRun(task, { id: checkedId(requestId), source: "manual", actorId: databaseScope()?.userId }));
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
    const skillVersionId = await checkedSkillVersion(client, workspaceId, input.skillVersionId);
    return insertRun(queue, client, {
      id, workspaceId, chatId, skillVersionId, actorId: databaseScope()?.userId, title: Array.from(topic).slice(0, 60).join("") || "每日简报", model, topic, source: "chat",
    });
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
        SELECT * FROM p2_tasks WHERE id = $1 AND workspace_id = $2 AND kind = $3 AND status = 'active'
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

export async function automationHistory(workspaceId) {
  const pool = database();
  const [tasks, runs] = await Promise.all([
    pool.query(`SELECT ${taskColumns} FROM p2_tasks WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 100`, [workspaceId]),
    pool.query(`
      SELECT ${runColumns}, coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'format', a.format, 'size', a.size) ORDER BY a.position)
        FROM artifacts a WHERE a.automation_run_id = r.id AND r.status = 'completed'
      ), '[]'::jsonb) AS artifacts
      FROM p2_runs r WHERE r.workspace_id = $1 ORDER BY r.created_at DESC LIMIT 100
    `, [workspaceId]),
  ]);
  return { tasks: tasks.rows, runs: runs.rows };
}

export async function cancelAutomationRun(workspaceId, id) {
  return transaction(database(), async (client) => {
    const { rows: [run] } = await client.query(
      "SELECT status FROM p2_runs WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id, workspaceId],
    );
    if (!run) throw new RequestError("notFound", 404);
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
  });
}
