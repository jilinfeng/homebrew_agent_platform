import { prepareMemory } from "../capabilities/memory-runtime.js";
import { randomUUID } from "node:crypto";
import { database, scopedLockedConnection, transaction, withDatabaseScope } from "../database/client.js";
import { reserveExecution } from "../resources/limits.js";
import { RequestError, uuid } from "../workbench/request.js";
import { workspaceModel } from "../agent-runtime/model-credentials.js";
import { recordRunConfig, runtimeConfig } from "../config/runtime.js";
import { createUsageMeter, recoverRunUsage, usageOperation } from "../usage/runtime.js";
import { automationBoss, runQueue, triggerQueue } from "./queue.js";
import { dispatchCronTasks, dispatchScheduledTask, skipOverdueOneTimeTasks } from "./tasks.js";
import { crossedCronMinute } from "./cron.js";
import { BriefingError, draftBriefing } from "./briefing.js";
import { runCapabilities } from "../capabilities/run-capabilities.js";
import { draftScript, ScriptError } from "../capabilities/scripts.js";
import { briefingArtifact, preparedAutomationArtifacts, stageAutomationArtifacts } from "./reports.js";
import { commitArtifacts } from "../workbench/artifacts/artifacts.js";
import { checkProjectRoot, getProject, initializeProjectChat } from "../workbench/projects/projects.js";

const active = ["queued", "running", "publishing"];

async function withRunLock(id, operation) {
  const client = await database().connect();
  const disconnected = new AbortController();
  let locked;
  let discard;
  const lost = (error) => {
    discard = error;
    disconnected.abort("retry");
  };
  client.on("error", lost);
  try {
    const query = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 8210)) AS held", [id]);
    locked = query.rows[0].held;
    if (!locked) return false;
    await operation(client, disconnected.signal);
    return true;
  } finally {
    try {
      if (locked && !discard) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 8210))", [id]);
    } catch (error) {
      discard = error;
    } finally {
      client.removeListener("error", lost);
      client.release(discard);
    }
  }
}

function finish(client, id, status, error = null, scriptExitCode = null, preserveDelivery = false) {
  return client.query(`
    UPDATE p2_runs SET status = $2, error = $3, finished_at = clock_timestamp(),
      script_exit_code = coalesce($4, script_exit_code), artifact_delivery = CASE WHEN $5 THEN artifact_delivery END
    WHERE id = $1 AND status IN ('queued', 'running', 'publishing')
  `, [id, status, error, scriptExitCode, preserveDelivery]);
}

async function generate(client, run, signal) {
  const controller = new AbortController();
  const forward = () => controller.abort("retry");
  if (signal.aborted) forward();
  else signal.addEventListener("abort", forward, { once: true });
  const timeLeft = Math.max(1, run.limits.seconds * 1000 - (Date.now() - +run.started_at));
  const deadline = Date.now() + timeLeft;
  const timeout = setTimeout(() => controller.abort("timeout"), timeLeft);
  let polling;
  const timer = setInterval(() => {
    if (polling) return;
    polling = client.query(`
      SELECT cancel_requested AS stop
      FROM p2_runs WHERE id = $1`, [run.id])
      .then(({ rows: [state] }) => { if (state?.stop) controller.abort("stopped"); })
      .catch(forward)
      .finally(() => { polling = undefined; });
  }, 500);
  let report;
  let files;
  let failure;
  let scriptExitCode;
  const usageMeter = createUsageMeter(client, "automation", run);
  try {
    const config = await runtimeConfig(client);
    if (run.script_id) {
      await recordRunConfig(client, "p2_runs", run, config, {});
      report = await usageMeter.tool(run.script_id, usageOperation("script", run.id),
        () => draftScript(run, controller.signal, deadline), { signal: controller.signal });
    } else {
      const model = await workspaceModel(run, undefined, config);
      const memory = await prepareMemory(run, run.topic, false);
      memory.bind?.(model.profile);
      const capabilities = await runCapabilities(run.workspace_id, run.topic, run.skill_version_id, config, run.config_snapshot);
      capabilities.tools.push(...memory.tools);
      await recordRunConfig(client, "p2_runs", run, config, {
        ...model, model: run.model, skillVersion: capabilities.skill?.id, context7Credential: capabilities.context7Credential,
      });
      controller.signal.throwIfAborted();
      report = await draftBriefing(run, controller, capabilities, model, usageMeter);
    }
    files = report.artifacts ?? [briefingArtifact(run, report.markdown)];
    stageAutomationArtifacts(run, files);
  } catch (error) {
    if (error instanceof ScriptError) scriptExitCode = error.exitCode;
    failure = error instanceof BriefingError || error instanceof ScriptError || error instanceof RequestError ? error.message : "unavailable";
    if (!controller.signal.aborted) console.error("Automation run ended", run.id, error.code || failure);
  } finally {
    clearInterval(timer);
    clearTimeout(timeout);
    await polling;
    signal.removeEventListener("abort", forward);
  }

  const reason = controller.signal.aborted ? controller.signal.reason : failure;
  if (reason === "retry") throw new Error("Briefing worker interrupted");
  if (reason) {
    const { rows: [state] } = await client.query("SELECT cancel_requested FROM p2_runs WHERE id = $1", [run.id]);
    const cancelled = reason === "stopped" || state?.cancel_requested;
    await finish(client, run.id, cancelled ? "cancelled" : "failed", cancelled ? "stopped" : reason, scriptExitCode);
    return null;
  }

  const { sources, exitCode = null } = report;
  const { rows: [ready] } = await client.query(`
    UPDATE p2_runs SET status = 'publishing', artifact_delivery = $2, sources = $3, script_exit_code = $4
    WHERE id = $1 AND status = 'running' AND NOT cancel_requested
    RETURNING *
  `, [run.id, JSON.stringify(files), JSON.stringify(sources), exitCode]);
  if (!ready) await finish(client, run.id, "cancelled", "stopped");
  return ready;
}

async function processRun(id, signal, recoverOnly = false, deferred = false) {
  const { rows: [{ workspaceId }] } = await database().query(
    'SELECT workbench_scope.automation_run($1) AS "workspaceId"', [id],
  );
  if (!workspaceId) return;
  let result;
  const acquired = await withRunLock(id, async (lock, disconnected) => {
    result = await withDatabaseScope({ workspaceId }, () =>
      processScopedRun(scopedLockedConnection(lock), id, AbortSignal.any([signal, disconnected]), recoverOnly));
  });
  if (!acquired && !recoverOnly && !deferred) throw new Error("Briefing already has an active worker");
  return acquired && result !== "deferred";
}

async function claimResource(connection, run) {
  const limits = await reserveExecution(connection, "automation", run.id);
  if (!limits && !run.resource_deferred) {
    await connection.query("UPDATE p2_runs SET resource_deferred=true WHERE id=$1", [run.id]);
  }
  return limits;
}

async function processScopedRun(client, id, signal, recoverOnly) {
  let { rows: [run] } = await client.query(`
    SELECT * FROM p2_runs WHERE id = $1`, [id]);
  if (!run || !active.includes(run.status) || run.execution_id) return;
  await recoverRunUsage(client, "automation", run.id);
  if (run.cancel_requested) return finish(client, id, "cancelled", "stopped");
  if (run.project_id || run.input_artifacts.length) {
    try {
      return await transaction(client, async (connection) => {
        const { rows: [latest] } = await connection.query("SELECT * FROM p2_runs WHERE id=$1 FOR UPDATE", [id]);
        if (!active.includes(latest.status) || latest.execution_id) return;
        if (latest.cancel_requested) return finish(connection, id, "cancelled", "stopped");
        signal.throwIfAborted();
        if (!await claimResource(connection, latest)) return "deferred";
        const session = randomUUID();
        const execution = randomUUID();
        const project = run.project_id && await getProject(connection, run.workspace_id, run.project_id);
        await checkProjectRoot(project, null);
        await connection.query(`
          INSERT INTO p1_sessions(id, workspace_id, title, project_id) VALUES ($1,$2,$3,$4)`,
        [session, run.workspace_id, run.title, run.project_id]);
        if (project) await initializeProjectChat(connection, project, session);
        await connection.query(`
          INSERT INTO p1_runs(id, session_id, workspace_id, model, locale, prompt, skill_version_id, input_artifacts, resource_active)
          VALUES ($1,$2,$3,$4,'zh-CN',$5,$6,$7,true)`,
        [execution, session, run.workspace_id, run.model, run.topic || run.title, run.skill_version_id, run.input_artifacts]);
        await connection.query(`
          UPDATE p2_runs SET status='running', started_at=clock_timestamp(), execution_id=$2 WHERE id=$1`,
        [id, execution]);
      });
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      return finish(client, id, "failed", error.message);
    }
  }
  if (run.status !== "publishing") {
    if (recoverOnly) return finish(client, id, "failed", "deliveryFailed");
    const claimed = await transaction(client, async (connection) => {
      const { rows: [state] } = await connection.query("SELECT * FROM p2_runs WHERE id=$1 FOR UPDATE", [id]);
      if (!active.includes(state.status) || state.cancel_requested) {
        await finish(connection, id, "cancelled", "stopped");
        return null;
      }
      const limits = await claimResource(connection, state);
      if (!limits) return "deferred";
      const { rows: [ready] } = await connection.query(`
        UPDATE p2_runs SET status = 'running', started_at = coalesce(started_at, clock_timestamp())
        WHERE id = $1 RETURNING *
      `, [id]);
      return { ...ready, limits };
    });
    if (!claimed || claimed === "deferred") return claimed;
    run = await generate(client, claimed, signal);
    if (!run) return;
  }
  signal.throwIfAborted();

  try {
    await transaction(client, async (connection) => {
      const { rows: [state] } = await connection.query(`
        SELECT cancel_requested AS stop
        FROM p2_runs WHERE id = $1 FOR UPDATE`, [id]);
      if (state.stop) return finish(connection, id, "cancelled", "stopped");
      await commitArtifacts(connection, run, preparedAutomationArtifacts(run));
      await finish(connection, id, "completed");
    });
  } catch (error) {
    if (error instanceof RequestError && error.message === "resourceStorageFull") {
      return finish(client, id, "failed", error.message, null, true);
    }
    if (!recoverOnly) throw error;
    return finish(client, id, "failed", "publishFailed", null, true);
  }
}

async function reconcile(boss, signal) {
  await skipOverdueOneTimeTasks(boss);
  const { rows } = await database().query("SELECT id FROM workbench_scope.recovery_candidates()");
  for (const { id } of rows) {
    if (signal.aborted) return;
    const [job] = await boss.findJobs(runQueue, { id, limit: 1 });
    if (!job || ["failed", "cancelled", "completed"].includes(job.state)) {
      await processRun(id, signal, true);
    }
  }
}

export async function startAutomationWorker(signal) {
  const boss = automationBoss({ worker: true });
  await boss.start();
  let reconcileCycle;
  let deferredCycle;
  let cronPoll;
  let lastObservation;
  try {
    await boss.work(triggerQueue, { pollingIntervalSeconds: 1 }, async ([job]) => {
      if (!job || !uuid.test(job.data?.taskId) || !Number.isInteger(job.data?.revision)) return;
      await dispatchScheduledTask(boss, job);
    });
    await boss.work(runQueue, { pollingIntervalSeconds: 1 }, async ([job]) => {
      if (!job || !uuid.test(job.data?.runId)) return;
      await processRun(job.data.runId, AbortSignal.any([signal, job.signal]));
    });
    const { rows: [{ now }] } = await database().query("SELECT clock_timestamp() AS now");
    lastObservation = now;
    const cronTimer = setInterval(() => {
      if (signal.aborted || cronPoll) return;
      cronPoll = (async () => {
        const { rows: [{ now }] } = await database().query("SELECT clock_timestamp() AS now");
        const previous = lastObservation;
        lastObservation = now;
        if (!signal.aborted && crossedCronMinute(previous, now)) {
          await dispatchCronTasks(boss, previous, now);
        }
      })().catch((error) => {
        lastObservation = undefined;
        console.error("Automation Cron error", error.code || error.name);
      }).finally(() => { cronPoll = undefined; });
    }, 1000);
    const deferredTimer = setInterval(() => {
      if (signal.aborted || deferredCycle) return;
      deferredCycle = (async () => {
        const { rows } = await database().query("SELECT id FROM workbench_scope.deferred_automations()");
        for (const { id } of rows) {
          if (signal.aborted || await processRun(id, signal, false, true)) break;
        }
      })().catch((error) => console.error("Automation deferred run error", error.code || error.name))
        .finally(() => { deferredCycle = undefined; });
    }, 1000);
    const timer = setInterval(() => {
      if (signal.aborted || reconcileCycle) return;
      reconcileCycle = reconcile(boss, signal)
        .catch((error) => console.error("Automation recovery error", error.code || error.name))
        .finally(() => { reconcileCycle = undefined; });
    }, 15000);
    return async () => {
      clearInterval(cronTimer);
      clearInterval(deferredTimer);
      await deferredCycle;
      clearInterval(timer);
      await cronPoll;
      await boss.stop({ timeout: 6000 });
      await reconcileCycle;
    };
  } catch (error) {
    await boss.stop();
    throw error;
  }
}
