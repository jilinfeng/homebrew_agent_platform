import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../agent-runtime/pi-session.js";
import { workspaceModel } from "../agent-runtime/model-credentials.js";
import { collectTurnUsage } from "../agent-runtime/turn-usage.js";
import { workbenchPrompt } from "../workbench/chat/prompt.js";
import { liveWebTools, readWebSources, webSourcesMarkdown } from "../agent-runtime/web/live-web.js";
import { dailyBriefingInstructions } from "../automations/briefing.js";
import { startAutomationWorker } from "../automations/worker.js";
import { activeStatuses, appendRunEvent } from "../workbench/chat/chats.js";
import { RequestError } from "../workbench/request.js";
import { database, scopedLockedConnection, transaction, withDatabaseScope } from "../database/client.js";
import { workspaceTools } from "../workbench/workspaces/files.js";
import { artifactTool, clearInterruptedArtifacts, commitArtifacts, stageArtifact } from "../workbench/artifacts/artifacts.js";
import { checkRunTools, runCapabilities } from "../capabilities/run-capabilities.js";
import { chatSandboxEnabled, chatSandboxTools, cleanupChatSandbox, closeChatSandbox } from "../capabilities/chat-sandbox.js";
import { stagedChatFiles } from "../workbench/artifacts/chat-staging.js";
import { prepareProjectWork } from "../workbench/projects/projects.js";

const root = resolve(process.env.P1_DATA_DIR || ".p1-data");
const pool = database();
const stopping = new AbortController();
const artifactRecoveryWindow = 24 * 60 * 60 * 1000;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stopping.abort("interrupted"));
}

async function claim(client) {
  const { rows } = await client.query("SELECT * FROM workbench_scope.chat_candidates()");
  for (const candidate of rows) {
    const lock = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 1571)) AS held", [candidate.session_id]);
    if (!lock.rows[0].held) continue;
    const query = await transaction(client, (connection) => connection.query(`
      SELECT r.*, s.session_file, s.project_id, workbench_scope.sandbox_tenant() AS tenant_id,
        workbench_scope.run_allowed(r.actor_id) AS allowed
      FROM p1_runs r JOIN p1_sessions s ON s.id = r.session_id
      WHERE r.session_id = $1 AND r.status IN ('queued', 'running')`, [candidate.session_id]),
    { workspaceId: candidate.workspace_id });
    if (query.rowCount) return query.rows[0];
    await unlock(client, candidate.session_id);
  }
  return null;
}

async function unlock(client, id) {
  await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 1571))", [id]);
}

function terminal(client, id, status, error, usage) {
  return appendRunEvent(client, id, { status, error, usage }, { status, error });
}

async function publishReply(client, run, delivery) {
  const expired = delivery.expiresAt && Date.now() >= delivery.expiresAt;
  const staged = new Map();
  for (const { id, name, content, sha256, size } of expired ? [] : delivery.files) {
    const file = { name, content };
    stageArtifact(staged, file, id, id);
    if (sha256 && (staged.get(id).sha256 !== sha256 || staged.get(id).size !== size)) {
      throw new Error("Staged artifact integrity check failed");
    }
  }
  const completed = await transaction(client, async (connection) => {
    const { rows: [state] } = await connection.query(`
      SELECT cancel_requested OR NOT workbench_scope.run_allowed(actor_id) AS stop
      FROM p1_runs WHERE id = $1 FOR UPDATE`, [run.id]);
    await connection.query("UPDATE p1_runs SET artifact_delivery = NULL WHERE id = $1", [run.id]);
    await connection.query("DELETE FROM p5_chat_artifact_staging WHERE run_id = $1", [run.id]);
    if (state.stop || expired) {
      await terminal(connection, run.id, state.stop ? "cancelled" : "failed",
        state.stop ? "stopped" : "artifactDeliveryExpired", delivery.usage);
      return false;
    }
    if (delivery.sessionFile) {
      await connection.query("UPDATE p1_sessions SET session_file = $2 WHERE id = $1", [run.session_id, delivery.sessionFile]);
    }
    const artifacts = await commitArtifacts(connection, run, staged);
    await appendRunEvent(connection, run.id, { status: "completed", artifacts, usage: delivery.usage }, { status: "completed" });
    return true;
  });
  if (completed && delivery.sessionFile && run.session_file) {
    await rm(dirname(dirname(join(root, run.session_file))), { recursive: true, force: true });
  }
  if (!completed) {
    await clearInterruptedArtifacts(run);
    if (delivery.sessionFile) await rm(dirname(dirname(join(root, delivery.sessionFile))), { recursive: true, force: true });
  }
}

async function cleanHostStaging(run, needed) {
  if (needed) await cleanupChatSandbox(run).catch(() => console.error("Sandbox staging cleanup deferred", run.id));
}

async function runJob(lock, run) {
  const client = scopedLockedConnection(lock);
  const closed = (run.status === "running" || run.artifact_delivery) && await closeChatSandbox(client, run.id);
  if (run.artifact_delivery) {
    if (!stopping.signal.aborted) {
      await publishReply(client, run, run.artifact_delivery);
      await cleanHostStaging(run, closed || run.artifact_delivery.sandbox);
    }
    return;
  }
  if (run.status === "running") {
    const files = await stagedChatFiles(client, run.id);
    if (files.length && !stopping.signal.aborted) {
      await publishReply(client, run, { files, expiresAt: +files[0].staged_at + artifactRecoveryWindow });
      await cleanHostStaging(run, true);
      return;
    }
    if (stopping.signal.aborted) return;
    await clearInterruptedArtifacts(run);
    await cleanHostStaging(run, closed);
  }
  if (run.cancel_requested || !run.allowed) return terminal(client, run.id, "cancelled", "stopped");
  if (run.status === "running" || stopping.signal.aborted) {
    return terminal(client, run.id, "failed", "interrupted");
  }
  const started = await appendRunEvent(client, run.id, { status: "running" }, {
    status: "running", requireActiveActor: true,
  });
  if (!started) return terminal(client, run.id, "cancelled", "stopped");

  const runDir = join(root, "pi", run.workspace_id, run.session_id, run.id);
  const previous = run.session_file ? join(root, run.session_file) : null;
  const sessionDir = join(runDir, "sessions");
  let session;
  let manager;
  let unsubscribe;
  let stopReason;
  let pending = "";
  let pendingThinking = "";
  let thinkingBlock;
  let hasThinking = false;
  let flushing = false;
  let writeError;
  let io = Promise.resolve();
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, stopping.signal]);
  const artifacts = new Map();
  const fetched = new Map();
  const usage = collectTurnUsage();
  const startedAt = performance.now();
  const onDisconnect = () => abort.abort("interrupted");
  lock.on("error", onDisconnect);
  const stopSession = () => { void session?.abort().catch(() => {}); };
  signal.addEventListener("abort", stopSession, { once: true });
  const timer = setTimeout(() => abort.abort("timeout"), 180000);

  function flush() {
    if ((!pending && !pendingThinking) || writeError) return;
    const payload = {
      ...(pending && { delta: pending }),
      ...(pendingThinking && { thinkingDelta: pendingThinking }),
    };
    pending = "";
    pendingThinking = "";
    return appendRunEvent(client, run.id, payload, { requireActiveActor: true });
  }

  // Batch token deltas and check cancellation independent of model activity.
  const tick = setInterval(() => {
    if (flushing || signal.aborted) return;
    flushing = true;
    io = (async () => {
      const { rows: [state] } = await client.query(`
        SELECT cancel_requested OR NOT workbench_scope.run_allowed(actor_id) AS stop, status
        FROM p1_runs WHERE id = $1`, [run.id]);
      if (!state || !activeStatuses.includes(state.status)) abort.abort("interrupted");
      else if (state.stop) abort.abort("stopped");
      else await flush();
    })().catch((error) => {
      writeError = error;
      abort.abort("interrupted");
    }).finally(() => { flushing = false; });
  }, 200);

  let failure;
  try {
    let sessionFile;
    if (previous) {
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      sessionFile = join(sessionDir, basename(previous));
      await copyFile(previous, sessionFile);
    }
    const { profile, searchKey } = await workspaceModel(run, run.thinking_level ?? undefined);
    const web = liveWebTools(searchKey);
    const capabilities = await runCapabilities(run.workspace_id, run.prompt, run.skill_version_id);
    const sandbox = chatSandboxEnabled();
    if (run.project_id && !sandbox) throw new RequestError("chatSandboxUnavailable", 503);
    const fileTools = sandbox ? chatSandboxTools({
      run, client, signal,
      prepareWork: () => prepareProjectWork(client, run),
      onQueue: (sandboxState) => appendRunEvent(client, run.id, { sandboxState }, { requireActiveActor: true }),
    }) : [...workspaceTools(run.workspace_id), artifactTool(artifacts, signal)];
    const tools = [...fileTools, ...capabilities.tools];
    const extensionTools = [...web.extensionTools, ...capabilities.extensionTools];
    const briefing = /简报|\bbriefing\b/iu.test(run.prompt)
      ? await dailyBriefingInstructions() : "";
    const worker = await createWorker({
      profile,
      runDir,
      observeUsage: usage.observe,
      workspaceSkill: capabilities.skill,
      tools,
      ...web,
      extensionFactories: [...web.extensionFactories, ...capabilities.extensions],
      extensionTools: [...extensionTools, ...capabilities.mcpNames],
      systemPrompt: [workbenchPrompt(run.locale, sandbox), capabilities.prompt, briefing].filter(Boolean).join("\n\n"),
      smokeContext: false,
    });
    const previousTurns = sessionFile ? [] : (await client.query(`
      SELECT prompt, answer FROM p1_runs WHERE session_id = $1 AND status = 'completed'
      ORDER BY created_at, id`, [run.session_id])).rows;
    ({ session, manager } = await worker.openSession(sessionFile, previousTurns));
    checkRunTools(session, [...tools.map(({ name }) => name), ...extensionTools], capabilities.mcpNames);
    if (sandbox && fileTools.some((tool) => session.getToolDefinition(tool.name) !== tool)) {
      throw new Error("Unexpected implementation of sandbox tools");
    }
    if (signal.aborted) throw new Error("Run was interrupted before prompting");
    unsubscribe = session.subscribe((event) => {
      if (event.type === "message_update") {
        const { type, delta, contentIndex } = event.assistantMessageEvent;
        if (type === "text_delta") pending += delta;
        if (type === "thinking_delta" && delta) {
          if (hasThinking && thinkingBlock !== contentIndex) pendingThinking += "\n\n";
          pendingThinking += delta;
          thinkingBlock = contentIndex;
          hasThinking = true;
        }
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        stopReason = event.message.stopReason;
        thinkingBlock = undefined;
        usage.add(event.message.usage);
      }
      if (event.type === "compaction_end" && event.result) usage.add(event.result.usage);
      readWebSources(fetched, event);
    });
    await session.prompt(run.prompt, { expandPromptTemplates: false });
    await session.waitForIdle();
    if (stopReason !== "stop") failure = "incomplete";
  } catch (error) {
    console.error("Worker could not complete run", run.id, error.code || error.name);
    failure = error instanceof RequestError ? error.message : "unavailable";
  } finally {
    clearInterval(tick);
    clearTimeout(timer);
    unsubscribe?.();
    session?.dispose();
    signal.removeEventListener("abort", stopSession);
    lock.removeListener("error", onDisconnect);
  }

  await io;
  if (writeError) throw writeError;
  if (!signal.aborted) await flush();
  failure = signal.aborted ? signal.reason : failure;
  if (!failure && !manager?.getSessionFile()) failure = "incomplete";
  const stats = usage.finish(Math.round(performance.now() - startedAt));
  if (failure) {
    const closed = await closeChatSandbox(client, run.id);
    if (stopping.signal.aborted && (await stagedChatFiles(client, run.id)).length) {
      // A replacement Worker can finish publishing without replaying this turn.
      return;
    }
    await transaction(client, async (connection) => {
      await connection.query("DELETE FROM p5_chat_artifact_staging WHERE run_id = $1", [run.id]);
      await terminal(connection, run.id, failure === "stopped" ? "cancelled" : "failed", failure, stats);
    });
    await cleanHostStaging(run, closed);
    await rm(runDir, { recursive: true, force: true });
    return;
  }

  const file = manager.getSessionFile();
  await stat(file);
  const appendix = fetched.size ? webSourcesMarkdown(fetched, run.locale === "en" ? "Sources read" : "已阅读的来源") : "";
  const snapshot = chatSandboxEnabled();
  const selections = snapshot ? await stagedChatFiles(client, run.id) : [];
  const delivery = {
    sessionFile: relative(root, file),
    usage: stats,
    sandbox: snapshot,
    ...(selections.length && { expiresAt: +selections[0].staged_at + artifactRecoveryWindow }),
    files: snapshot ? selections : [...artifacts.values()].map(({ id, name, format, bytes }) => {
      const content = bytes.toString("utf8");
      const verified = format === "md" && bytes.length + Buffer.byteLength(appendix) <= 256 * 1024;
      return { id, name, content: verified ? content + appendix : content };
    }),
  };
  // Commit the exact reply payload before writing files so a restart can finish without rerunning the model.
  await client.query("UPDATE p1_runs SET artifact_delivery = $2 WHERE id = $1", [run.id, JSON.stringify(delivery)]);
  const released = await closeChatSandbox(client, run.id);
  await publishReply(client, run, delivery);
  await cleanHostStaging(run, released);
}

let stopAutomation;
try {
  stopAutomation = await startAutomationWorker(stopping.signal);
  console.log("Workbench Worker ready");
  while (!stopping.signal.aborted) {
    let client;
    let run;
    let fatal;
    const onError = (error) => { fatal = error; };
    try {
      client = await pool.connect();
      client.on("error", onError);
      run = await claim(client);
      if (run) await withDatabaseScope({ workspaceId: run.workspace_id }, () => runJob(client, run));
    } catch (error) {
      console.error("Worker cycle failed", error.code || error.name);
      fatal ??= error;
      await delay(1000);
    } finally {
      if (client) {
        try {
          if (run && !fatal) await unlock(client, run.session_id);
        } catch (error) {
          fatal = error;
        } finally {
          client.removeListener("error", onError);
          client.release(fatal);
        }
      }
    }
    if (!run && !stopping.signal.aborted) await delay(350);
  }
} finally {
  await stopAutomation?.();
  await pool.end();
}
