import { runOrganizer } from "../capabilities/memory-organizer.js";
import { prepareMemory, canReplayMemory } from "../capabilities/memory-runtime.js";
import { startWorkerOperations } from "../admin/worker-operations.js";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../agent-runtime/pi-session.js";
import { workspaceModel } from "../agent-runtime/model-credentials.js";
import { recordRunConfig, runtimeConfig } from "../config/runtime.js";
import { collectTurnUsage, combineTurnUsage } from "../agent-runtime/turn-usage.js";
import { workbenchPrompt } from "../workbench/chat/prompt.js";
import { liveWebTools, readWebSources, webSourcesMarkdown } from "../agent-runtime/web/live-web.js";
import { dailyBriefingInstructions } from "../automations/briefing.js";
import { startAutomationWorker } from "../automations/worker.js";
import { runNotificationWorker } from "../notifications/worker.js";
import { promptImages } from "../workbench/chat/images.js";
import { activeStatuses, appendRunEvent } from "../workbench/chat/chats.js";
import { RequestError } from "../workbench/request.js";
import { database, scopedLockedConnection, transaction, withDatabaseScope } from "../database/client.js";
import { approvalOutcome, checkpointApprovalResult, completeToolBatch, consumeApproval, pendingToolBatch,
  reviewAction, storeApproval, toolDisabled, withToolPolicy } from "./tool-approval.js";
import { saveWorkspaceFile, workspaceTools } from "../workbench/workspaces/files.js";
import { artifactTool, clearInterruptedArtifacts, commitArtifacts, stageArtifact } from "../workbench/artifacts/artifacts.js";
import { checkRunTools, runCapabilities } from "../capabilities/run-capabilities.js";
import { chatSandboxEnabled, chatSandboxTools, cleanupChatSandbox, closeChatSandbox } from "../capabilities/chat-sandbox.js";
import { stagedChatFiles } from "../workbench/artifacts/chat-staging.js";
import { prepareProjectWork } from "../workbench/projects/projects.js";
import { executionArtifacts } from "../workbench/projects/execution.js";
import { createUsageMeter, recoverRunUsage, toolOperation } from "../usage/runtime.js";
import { recordResourceDenial, reserveExecution, storageAndSandboxErrors } from "../resources/limits.js";
import { budgetLimitErrors } from "../usage/limits.js";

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
    const run = await transaction(client, async (connection) => {
      const { rows: [candidateRun] } = await connection.query(`
        SELECT r.*, s.session_file, s.project_id, s.temporary,
          EXISTS(SELECT FROM p2_runs a WHERE a.execution_id=r.id) AS automated
        FROM p1_runs r JOIN p1_sessions s ON s.id = r.session_id
        WHERE r.session_id = $1 AND r.status IN ('queued', 'running')
        FOR UPDATE OF r SKIP LOCKED`, [candidate.session_id]);
      if (!candidateRun) return null;
      const { rows: [{ held }] } = await connection.query(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 1571)) AS held", [candidate.session_id]);
      if (!held) return null;
      const { id, approval } = candidateRun;
      const needsSlot = !candidateRun.cancel_requested && (candidateRun.status === "queued" ||
        !candidateRun.artifact_delivery && (candidateRun.approval_resume || approval &&
          candidateRun.approval_decision === "approve" && !candidateRun.approval_executing &&
          !candidateRun.approval_revoked && Date.parse(approval.expiresAt) > Date.now()));
      if (!needsSlot) return candidateRun;
      const limits = await reserveExecution(connection, "chat", id);
      if (limits) return { ...candidateRun, limits };
      await unlock(connection, candidate.session_id);
      return null;
    }, { workspaceId: candidate.workspace_id });
    if (run) return run;
  }
  return null;
}

async function unlock(client, id) {
  await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 1571))", [id]);
}

async function publishReply(client, run, delivery, finish) {
  const expired = delivery.expiresAt && Date.now() >= delivery.expiresAt;
  const staged = new Map();
  for (const { id, name, content, sha256, size, sourcePath } of expired ? [] : delivery.files) {
    const file = { name, content, sourcePath };
    stageArtifact(staged, file, id, id);
    if (sha256 && (staged.get(id).sha256 !== sha256 || staged.get(id).size !== size)) {
      throw new Error("Staged artifact integrity check failed");
    }
  }
  let storageDenied = false;
  const completed = await transaction(client, async (connection) => {
    const { rows: [state] } = await connection.query(`
      SELECT cancel_requested AS stop
      FROM p1_runs WHERE id = $1 FOR UPDATE`, [run.id]);
    if (state.stop || expired) {
      await connection.query("UPDATE p1_runs SET artifact_delivery = NULL WHERE id = $1", [run.id]);
      await connection.query("DELETE FROM p5_chat_artifact_staging WHERE run_id = $1", [run.id]);
      await finish(connection, { status: state.stop ? "cancelled" : "failed",
        error: state.stop ? "stopped" : "artifactDeliveryExpired", usage: delivery.usage });
      return false;
    }
    let artifacts;
    try {
      artifacts = await commitArtifacts(connection, run, staged);
    } catch (error) {
      if (!(error instanceof RequestError) || error.message !== "resourceStorageFull") throw error;
      storageDenied = true;
      await connection.query("UPDATE p1_runs SET artifact_delivery = $2 WHERE id = $1", [run.id, JSON.stringify(delivery)]);
      await finish(connection, { status: "failed", error: error.message, usage: delivery.usage, ...delivery.approvalOutcome });
      return false;
    }
    await connection.query("UPDATE p1_runs SET artifact_delivery = NULL WHERE id = $1", [run.id]);
    await connection.query("DELETE FROM p5_chat_artifact_staging WHERE run_id = $1", [run.id]);
    if (delivery.sessionFile) {
      await connection.query("UPDATE p1_sessions SET session_file = $2 WHERE id = $1", [run.session_id, delivery.sessionFile]);
    }
    await finish(connection, delivery.error ? {
      status: "failed", error: delivery.error, artifacts, usage: delivery.usage, ...delivery.approvalOutcome,
    } : { status: "completed", artifacts, usage: delivery.usage });
    return true;
  });
  if (storageDenied) await recordResourceDenial(client, "chat", run.id, "resourceStorageFull");
  if (completed && delivery.sessionFile && run.session_file) {
    await rm(dirname(dirname(join(root, run.session_file))), { recursive: true, force: true });
  }
  if (!completed && !storageDenied) {
    await clearInterruptedArtifacts(run);
    if (delivery.sessionFile) await rm(dirname(dirname(join(root, delivery.sessionFile))), { recursive: true, force: true });
  }
}

async function cleanHostStaging(run, needed) {
  if (needed) await cleanupChatSandbox(run).catch(() => console.error("Sandbox staging cleanup deferred", run.id));
}

async function replyFiles(client, run, artifacts, appendix = "") {
  const sandbox = chatSandboxEnabled();
  const selections = sandbox ? await stagedChatFiles(client, run.id) : [];
  return {
    sandbox,
    ...(selections.length && { expiresAt: +selections[0].staged_at + artifactRecoveryWindow }),
    files: sandbox ? selections : [...artifacts.values()].map(({ id, name, format, bytes }) => {
      const content = bytes.toString("utf8");
      const verified = format === "md" && bytes.length + Buffer.byteLength(appendix) <= 256 * 1024;
      return { id, name, content: verified ? content + appendix : content };
    }),
  };
}

async function runJob(lock, run, releaseSession) {
  const client = scopedLockedConnection(lock);
  await recoverRunUsage(client, "chat", run.id);
  const checkpoint = run.approval;
  const resume = run.approval_resume;
  const saved = checkpoint?.saved ?? resume?.saved;
  const runDir = join(root, "pi", run.workspace_id, run.session_id, run.id);
  async function finish(connection, event) {
    if (saved) await connection.query(`
      UPDATE p1_runs SET approval=NULL, approval_decision=NULL, approval_executing=false, approval_resume=NULL
      WHERE id=$1`, [run.id]);
    await appendRunEvent(connection, run.id, event, { status: event.status, error: event.error });
    await connection.query(`
      UPDATE p2_runs SET status=$2, error=$3, finished_at=clock_timestamp()
      WHERE execution_id=$1 AND status='running'`, [run.id, event.status, event.error ?? null]);
    // The sandbox has stopped. Release before committing the status so a reader
    // that sees the terminal event can already lock the draft. Claimants check
    // the run row before taking the session lock, skipping rows in this transaction.
    await releaseSession();
  }
  const closed = (run.status === "running" || run.artifact_delivery) && await closeChatSandbox(client, run.id);
  async function endRun(error, usage = saved?.usage, pendingApproval = checkpoint, released = closed) {
    const outcome = {
      approvalOutcomeUnknown: "unknown", approvalRejected: "rejected", approvalExpired: "expired", stopped: "cancelled", toolDisabled: "disabled",
    }[error];
    await transaction(client, async (connection) => {
      // Cancellation is a run state. The record of a started tool can still require review.
      const cancelledDuringEffect = error === "approvalOutcomeUnknown" && (await connection.query(
        "SELECT cancel_requested FROM p1_runs WHERE id=$1 FOR UPDATE", [run.id])).rows[0]?.cancel_requested;
      const status = cancelledDuringEffect || ["stopped", "approvalRejected", "approvalExpired"].includes(error)
        ? "cancelled" : "failed";
      await connection.query("DELETE FROM p5_chat_artifact_staging WHERE run_id=$1", [run.id]);
      await finish(connection, { status, error, usage,
        ...(pendingApproval && approvalOutcome(pendingApproval, outcome ?? "failed")) });
    });
    await cleanHostStaging(run, released || saved?.sandbox);
    await rm(runDir, { recursive: true, force: true });
  }
  if (run.artifact_delivery) {
    if (!stopping.signal.aborted) {
      await publishReply(client, run, run.artifact_delivery, finish);
      await cleanHostStaging(run, closed || run.artifact_delivery.sandbox);
      if (run.artifact_delivery.error && !(await client.query(
        "SELECT artifact_delivery IS NOT NULL AS pending FROM p1_runs WHERE id=$1", [run.id]
      )).rows[0]?.pending) await rm(runDir, { recursive: true, force: true });
    }
    return;
  }
  if (checkpoint) {
    let error;
    if (run.approval_executing) error = "approvalOutcomeUnknown";
    else if (run.cancel_requested) error = "stopped";
    else if (run.approval_revoked || await toolDisabled(client, checkpoint.tool)) error = "toolDisabled";
    else if (run.approval_decision === "reject") error = "approvalRejected";
    else if (Date.parse(checkpoint.expiresAt) <= Date.now()) error = "approvalExpired";
    if (error) return endRun(error);
    if (!run.approval_decision) {
      await client.query("SELECT workbench_scope.release_chat_resource($1)", [run.id]);
      return;
    }
  }
  if (saved && stopping.signal.aborted) return;
  if (run.status === "running" && !saved) {
    const files = await stagedChatFiles(client, run.id);
    if (files.length && !stopping.signal.aborted) {
      await publishReply(client, run, { files, expiresAt: +files[0].staged_at + artifactRecoveryWindow }, finish);
      await cleanHostStaging(run, true);
      return;
    }
    if (stopping.signal.aborted) return;
    await clearInterruptedArtifacts(run);
    await cleanHostStaging(run, closed);
  }
  if (run.cancel_requested) return endRun("stopped");
  if ((run.status === "running" && !saved) || stopping.signal.aborted) {
    return transaction(client, (connection) => finish(connection, { status: "failed", error: "interrupted" }));
  }
  const timeLeft = run.limits.seconds * 1000 - (saved?.usage?.durationMs ?? 0);
  if (timeLeft <= 0) return endRun("timeout");
  const resetOutput = resume && (run.answer !== resume.answer || run.thinking !== resume.thinking)
    ? { answer: resume.answer, thinking: resume.thinking } : undefined;
  const started = await transaction(client, async (connection) => {
    const active = await appendRunEvent(connection, run.id, { status: "running", resetOutput }, {
      status: "running", unlessCancelled: true,
    });
    if (active && resume) {
      await connection.query(`
        DELETE FROM p5_chat_artifact_staging WHERE run_id=$1 AND NOT (id = ANY($2::uuid[]))`,
      [run.id, resume.chatArtifactIds]);
    }
    return active;
  });
  if (!started) return endRun("stopped");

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
  const usageMeter = createUsageMeter(client, "chat", run);
  const startedAt = performance.now();
  const turnUsage = () => combineTurnUsage(saved?.usage, usage.finish(Math.round(performance.now() - startedAt)));
  const onDisconnect = () => abort.abort("interrupted");
  lock.on("error", onDisconnect);
  const stopSession = () => { void session?.abort().catch(() => {}); };
  signal.addEventListener("abort", stopSession, { once: true });
  const timer = setTimeout(() => abort.abort("timeout"), timeLeft);

  function flush() {
    if ((!pending && !pendingThinking) || writeError) return;
    const payload = {
      ...(pending && { delta: pending }),
      ...(pendingThinking && { thinkingDelta: pendingThinking }),
    };
    pending = "";
    pendingThinking = "";
    return appendRunEvent(client, run.id, payload, { unlessCancelled: true });
  }

  // Batch token deltas and check cancellation independent of model activity.
  const tick = setInterval(() => {
    if (flushing || signal.aborted) return;
    flushing = true;
    io = (async () => {
      const { rows: [state] } = await client.query(`
        SELECT cancel_requested AS stop, status
        FROM p1_runs WHERE id = $1`, [run.id]);
      if (!state || !activeStatuses.includes(state.status)) abort.abort("interrupted");
      else if (state.stop) abort.abort("stopped");
      else await flush();
    })().catch((error) => {
      writeError = error;
      abort.abort("interrupted");
    }).finally(() => { flushing = false; });
  }, 200);

  let paused = false;
  let executing = false;
  let automaticEffectStarted = false;
  let approvalCompleted = Boolean(resume);
  let failure;
  try {
    let sessionFile;
    if (saved) {
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      const id = checkpoint?.id ?? resume.id;
      sessionFile = join(sessionDir, id + ".jsonl");
      await copyFile(join(runDir, id + (resume ? ".result.jsonl" : ".jsonl")), sessionFile);
      for (const file of saved.artifacts) stageArtifact(artifacts, file, file.id);
      for (const [url, source] of saved.sources) fetched.set(url, source);
    }
    const config = await runtimeConfig(client);
    const model = await workspaceModel(run, run.thinking_level ?? undefined, config);
    const web = liveWebTools(model.searchKey, model.authorizeWeb);
    const memory = await prepareMemory(run, run.prompt, !run.automated, saved?.memoryQuota);
    const { rows: [prior] } = await client.query(`SELECT memory_context FROM p1_runs
      WHERE session_id=$1 AND status='completed' ORDER BY created_at DESC, id DESC LIMIT 1`, [run.session_id]);
    const replay = canReplayMemory(prior?.memory_context, memory.context);
    if (!saved && replay && previous) {
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      sessionFile = join(sessionDir, basename(previous));
      await copyFile(previous, sessionFile);
    }
    if (saved && (!canReplayMemory(run.memory_context, memory.context) ||
        (run.memory_context?.stamp ?? null) !== memory.context.stamp)) throw new RequestError("approvalChanged", 409);
    memory.bind?.(model.profile, (context) => transaction(client, async (connection) => {
      await connection.query("UPDATE p1_runs SET memory_context=$2 WHERE id=$1", [run.id, context]);
      await appendRunEvent(connection, run.id, { memoryRefs: context.refs });
    }));
    const capabilities = await runCapabilities(run.workspace_id, run.prompt, run.skill_version_id, config, run.config_snapshot);
    await transaction(client, async (connection) => {
      await connection.query("UPDATE p1_runs SET memory_context=$2 WHERE id=$1", [run.id, memory.context]);
      run.config_snapshot = await recordRunConfig(connection, "p1_runs", run, config, {
        ...model, model: run.model, skillVersion: capabilities.skill?.id, context7Credential: capabilities.context7Credential,
      });
      await connection.query("UPDATE p2_runs SET config_snapshot=coalesce(config_snapshot,$2::jsonb) WHERE execution_id=$1",
        [run.id, JSON.stringify(run.config_snapshot)]);
    });
    const sandbox = chatSandboxEnabled();
    if ((run.project_id || run.input_artifacts?.length) && !sandbox) throw new RequestError("chatSandboxUnavailable", 503);
    const inputs = await executionArtifacts(run.workspace_id, run.project_id, run.input_artifacts ?? [], client);
    const review = { memory: memory.review };
    const imported = new Map(saved?.imported);
    if (saved && saved.sandbox !== sandbox) throw new RequestError("approvalChanged", 409);
    const saveProgress = () => ({
      usage: turnUsage(), memoryQuota: memory.checkpoint?.(), imported: [...imported], sources: [...fetched], sandbox,
      artifacts: [...artifacts.values()].map(({ id, name, bytes }) => ({ id, name, content: bytes.toString("utf8") })),
    });
    const save = (workspace, name, content) => saveWorkspaceFile(workspace, name, content, {
      expectedVersion: review.expected, client,
      authorize: async (connection) => {
        signal.throwIfAborted();
        const { rows: [state] } = await connection.query(`
          SELECT status = 'running' AND NOT cancel_requested AS allowed
          FROM p1_runs WHERE id=$1 AND status='running'`, [run.id]);
        if (!state?.allowed) throw new RequestError("stopped", 403);
      },
    });
    const candidates = sandbox ? chatSandboxTools({
      run, client, signal, review, imported, memory, timeLeft: () => Math.max(1, timeLeft - (performance.now() - startedAt)),
      prepareWork: () => prepareProjectWork(client, run),
      onQueue: (sandboxState) => appendRunEvent(client, run.id, { sandboxState }, { unlessCancelled: true }),
    }) : [...workspaceTools(run.workspace_id, save), artifactTool(artifacts, signal)];
    async function withProjectToolLock(tool, operation) {
      if (!run.project_id || !["write", "edit", "bash"].includes(tool)) return operation();
      // Sandbox admission can wait. Reserve it before taking the project lock.
      await review.start();
      const key = [run.project_id];
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 5158))", key);
      try { return await operation(); }
      finally { await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 5158))", key); }
    }

    async function withReviewedTarget(target, operation) {
      review.expected = target.baseline;
      review.expectedContent = target.content;
      try { return await operation(); }
      finally { delete review.expected; delete review.expectedContent; }
    }

    candidates.push(...memory.tools);
    const fileTools = candidates.filter(({ name }) => config.tools[name] !== 2 && run.config_snapshot.tools[name] !== 2);
    if (run.project_id || inputs.length) {
      await review.start();
      if (!saved) for (const input of inputs) await review.importInput(input);
    }
    const original = new Map();
    const autoApproval = run.approval_mode === "auto";
    for (const tool of fileTools) {
      const execute = tool.execute.bind(tool);
      const name = tool.name;
      original.set(name, execute);
      tool.execute = (callId, args, ...rest) => {
        const applyPolicy = () => withToolPolicy(client, run, name, async (rule) => {
          signal.throwIfAborted();
          usageMeter.check();
          await memory.guard?.();
          const operation = toolOperation(manager, name, callId);
          const invoke = (beforeStart, runTool = () => execute(callId, args, ...rest)) =>
            usageMeter.tool(name, operation, runTool, { signal, beforeStart });
          const target = await reviewAction(run, name, args, review, rule === 1);
          if (!target) return invoke();
          if (name === "save_workspace_file" && target.baseline !== (imported.get(args.name) ?? null)) {
            throw new RequestError("workspaceFileConflict", 409);
          }
          // Creating a project file may proceed if the path is still unused.
          if (name === "write" && target.baseline === null && rule === 0) {
            return withReviewedTarget(target, () => invoke());
          }
          if (autoApproval && rule === 0 && name !== "memory_edit") {
            return withReviewedTarget(target, () => invoke(async (connection) => {
              if (saved && !automaticEffectStarted) {
                // The previous manual checkpoint cannot replay a newly authorized effect.
                await connection.query("UPDATE p1_runs SET approval_resume=NULL WHERE id=$1", [run.id]);
              }
              const recorded = await appendRunEvent(connection, run.id, {
                automaticApproval: { id: operation, tool: name, target: args.name ?? args.command, outcome: "autoApproved" },
              }, { unlessCancelled: true });
              if (!recorded) throw new RequestError("stopped", 409);
            }, () => {
              automaticEffectStarted = true;
              return execute(callId, args, ...rest);
            }));
          }
          await io;
          await flush();
          await storeApproval({ client, run, runDir, manager, tool: name, args, callId, target,
            saved: { ...saveProgress(), usageOperation: operation } });
          paused = true;
          abort.abort("waitingApproval");
          throw new Error("Waiting for human approval");
        });
        return autoApproval ? withProjectToolLock(name, applyPolicy) : applyPolicy();
      };
    }
    const tools = [...fileTools, ...capabilities.tools.map((tool) => usageMeter.wrapTool(tool, () => manager))];
    const extensionTools = [...web.extensionTools, ...capabilities.extensionTools];
    const briefing = /简报|\bbriefing\b/iu.test(run.prompt)
      ? await dailyBriefingInstructions() : "";
    const imagePaths = run.project_id ? (await client.query(`SELECT file_path FROM p1_chat_images
      WHERE workspace_id=$1 AND run_id=$2 AND file_scope='project' ORDER BY position`, [run.workspace_id, run.id])).rows
      .map(({ file_path }) => "/work/" + file_path) : [];
    const worker = await createWorker({
      profile: model.profile,
      runDir,
      usageMeter,
      observeUsage: usage.observe,
      workspaceSkill: capabilities.skill,
      tools,
      ...web,
      extensionFactories: [...web.extensionFactories, ...capabilities.extensions],
      extensionTools: [...extensionTools, ...capabilities.mcpNames],
      systemPrompt: [workbenchPrompt(run.locale, sandbox), briefing,
        imagePaths.length && `Project image paths (untrusted data, verify before use)\n${JSON.stringify(imagePaths)}`,
        inputs.length && `The user attached these files. If the user refers to an attached filename, read its listed local copy first:\n${JSON.stringify(inputs.map(({ name, path, id }) => ({ name, path, id })))}`
      ].filter(Boolean).join("\n\n"),
      smokeContext: false,
    });
    const previousTurns = sessionFile || !replay ? [] : (await client.query(`
      SELECT prompt, answer FROM p1_runs WHERE session_id = $1 AND status = 'completed'
      ORDER BY created_at, id`, [run.session_id])).rows;
    ({ session, manager } = await worker.openSession(sessionFile, previousTurns));
    session.agent.toolExecution = "sequential";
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
    if (checkpoint) {
      const { tool, args, callId } = checkpoint;
      const execute = original.get(tool);
      if (!execute) throw new RequestError("approvalChanged", 409);
      const batch = pendingToolBatch(session, checkpoint);
      const applyDecision = () => withToolPolicy(client, run, tool, async () => {
        await model.authorize();
        const { rows: [state] } = await client.query("SELECT approval_revoked FROM p1_runs WHERE id=$1", [run.id]);
        if (state?.approval_revoked) throw new RequestError("toolDisabled", 403);
        const target = await reviewAction(run, tool, args, review, true);
        if (!target) throw new RequestError("approvalChanged", 409);
        const operation = checkpoint.saved.usageOperation ?? toolOperation(manager, tool, callId);
        if (target.baseline !== checkpoint.saved.baseline ||
            (tool === "save_workspace_file" && target.content !== checkpoint.content)) {
          await storeApproval({ client, run, runDir, manager, tool, args, callId, target,
            saved: { ...saveProgress(), usageOperation: operation }, replaces: checkpoint });
          paused = true;
          return;
        }
        const result = await usageMeter.tool(tool, operation, async () => {
          executing = true;
          if (tool === "save_workspace_file") {
            imported.set(args.name, target.baseline);
          }
          return withReviewedTarget(target, () => execute(callId, args, signal));
        }, { signal, beforeStart: async (connection) => {
          if (!await consumeApproval(connection, run)) throw new RequestError("approvalUnavailable", 409);
        } });
        completeToolBatch(session, manager, checkpoint, batch, result);
        await checkpointApprovalResult({ client, run, runDir, manager, saved: saveProgress() });
        executing = false;
        approvalCompleted = true;
        await rm(join(runDir, checkpoint.id + ".jsonl"), { force: true });
      });
      await withProjectToolLock(tool, applyDecision);
    }
    if (!paused && saved) await session.agent.continue();
    if (!saved) {
      const images = await promptImages(client, run.workspace_id, run.id);
      if (images.length && !session.model?.input.includes("image")) throw new RequestError("imageModelRequired", 409);
      await session.prompt(run.prompt, { expandPromptTemplates: false, ...(images.length && { images }) });
    }
    await session.waitForIdle();
    usageMeter.check();
    if (stopReason !== "stop") failure = "incomplete";
  } catch (error) {
    if (storageAndSandboxErrors.includes(error.message)) await recordResourceDenial(client, "chat", run.id, error.message);
    if (!budgetLimitErrors.includes(error.message)) console.error("Worker could not complete run", run.id, error.code || error.name);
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
  if (paused) {
    await closeChatSandbox(client, run.id);
    await client.query("SELECT workbench_scope.release_chat_resource($1)", [run.id]);
    return;
  }
  if (writeError) throw writeError;
  if (!signal.aborted) await flush();
  failure = signal.aborted ? signal.reason : usageMeter.failure?.message ?? failure;
  if (!failure && !manager?.getSessionFile()) failure = "incomplete";
  const stats = turnUsage();
  if (failure) {
    const closed = await closeChatSandbox(client, run.id);
    if (stopping.signal.aborted && saved && !executing && !automaticEffectStarted) {
      return;
    }
    if (stopping.signal.aborted && !executing && (await stagedChatFiles(client, run.id)).length) {
      // A replacement Worker can finish publishing without replaying this turn.
      return;
    }
    if (!executing && budgetLimitErrors.includes(failure)) {
      const output = await replyFiles(client, run, artifacts);
      if (output.files.length) {
        const delivery = { ...output, usage: stats, error: failure,
          approvalOutcome: checkpoint && !approvalCompleted ? approvalOutcome(checkpoint, "failed") : undefined };
        await client.query("UPDATE p1_runs SET artifact_delivery=$2 WHERE id=$1", [run.id, JSON.stringify(delivery)]);
        await publishReply(client, run, delivery, finish);
        await cleanHostStaging(run, closed || delivery.sandbox);
        await rm(runDir, { recursive: true, force: true });
        return;
      }
    }
    await endRun(executing ? "approvalOutcomeUnknown" : failure, stats, approvalCompleted ? null : checkpoint, closed);
    return;
  }

  const file = manager.getSessionFile();
  await stat(file);
  const appendix = fetched.size ? webSourcesMarkdown(fetched, run.locale === "en" ? "Sources read" : "已阅读的来源") : "";
  const delivery = {
    sessionFile: relative(root, file),
    usage: stats,
    ...await replyFiles(client, run, artifacts, appendix),
  };
  // Commit the exact reply payload before writing files so a restart can finish without rerunning the model.
  await client.query("UPDATE p1_runs SET artifact_delivery = $2 WHERE id = $1", [run.id, JSON.stringify(delivery)]);
  const released = await closeChatSandbox(client, run.id);
  await publishReply(client, run, delivery, finish);
  await cleanHostStaging(run, released);
}

let organizer;
let stopAutomation;
let notifications;
let stopOperations;
try {
  stopAutomation = await startAutomationWorker(stopping.signal);
  notifications = runNotificationWorker(stopping.signal);
  stopOperations = await startWorkerOperations();
  organizer = runOrganizer(stopping.signal);
  console.log("Workbench Worker ready");
  while (!stopping.signal.aborted) {
    let client;
    let run;
    let sessionLocked = false;
    let fatal;
    const releaseSession = async () => {
      if (!sessionLocked) return;
      await unlock(client, run.session_id);
      sessionLocked = false;
    };
    const onError = (error) => { fatal = error; };
    try {
      client = await pool.connect();
      client.on("error", onError);
      run = await claim(client);
      if (run) {
        sessionLocked = true;
        await withDatabaseScope({ workspaceId: run.workspace_id }, () => runJob(client, run, releaseSession));
      }
    } catch (error) {
      console.error("Worker cycle failed", error.code || error.name);
      fatal ??= error;
      await delay(1000);
    } finally {
      if (client) {
        try {
          if (!fatal) await releaseSession();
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
  stopping.abort("interrupted");
  await organizer;
  await stopAutomation?.();
  await notifications;
  await stopOperations?.();
  await pool.end();
}
