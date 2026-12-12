import { randomUUID } from "node:crypto";
import { copyFile, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { transaction } from "../database/client.js";
import { runtimeConfig } from "../config/runtime.js";
import { controlledTools } from "../config/options.js";
import { appendRunEvent } from "../workbench/chat/chats.js";
import { RequestError } from "../workbench/request.js";
import { workspaceFileSnapshot } from "../workbench/workspaces/files.js";

async function workspaceTarget(workspace, name) {
  try { return await workspaceFileSnapshot(workspace, name); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export async function reviewAction(run, tool, args, review, forced = false) {
  if (tool === "memory_edit") return review.memory(args);
  if (tool === "bash") return { baseline: await review.fingerprint() };
  if (tool === "write_workspace_file" || tool === "save_workspace_file") {
    const before = await workspaceTarget(run.workspace_id, args.name);
    const content = tool === "save_workspace_file" ? await review.export(args.path) : args.content;
    return { before: before?.content ?? null, baseline: before?.version ?? null, content };
  }
  if ((tool === "write" || tool === "edit") && (forced || (run.project_id &&
      (!args.name.startsWith("/") || args.name.startsWith("/work/"))))) {
    const before = await review.inspect(args.name);
    return { before, baseline: before };
  }
  return null;
}

export function publicApproval({ saved, ...display }) { return display; }

async function toolRule(client, tool) {
  return (await runtimeConfig(client)).tools[tool] ?? 0;
}

export async function toolDisabled(client, tool) {
  return controlledTools.includes(tool) && await toolRule(client, tool) === 2;
}

export async function withToolPolicy(client, run, tool, operation) {
  if (!controlledTools.includes(tool)) return operation(0);
  const key = [run.workspace_id];
  await client.query("SELECT pg_advisory_lock_shared(421805,0)");
  try {
    await client.query("SELECT pg_advisory_lock_shared(hashtextextended($1,421805))", key);
    try {
      const rule = Math.max(await toolRule(client, tool), run.config_snapshot?.tools[tool] ?? 0);
      if (rule === 2) throw new RequestError("toolDisabled", 403);
      return await operation(rule);
    } finally {
      await client.query("SELECT pg_advisory_unlock_shared(hashtextextended($1,421805))", key);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock_shared(421805,0)");
  }
}

async function saveTranscript(manager, runDir, file) {
  const checkpoint = join(runDir, file);
  await copyFile(manager.getSessionFile(), checkpoint);
  for (const path of [checkpoint, runDir]) {
    const handle = await open(path, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }
}

export function approvalOutcome(approval, outcome) {
  return { approval: null, approvalOutcome: outcome, approvalId: approval.id };
}

export async function storeApproval({ client, run, runDir, manager, tool, args, callId, target, saved, replaces }) {
  const id = randomUUID();
  const approval = { id, tool, args, callId, projectId: run.project_id, workspaceId: run.workspace_id,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...(replaces && { replaces: replaces.id }),
    ...(Object.hasOwn(target, "before") && { before: target.before }),
    ...(["memory_edit", "save_workspace_file"].includes(tool) && { content: target.content }),
    saved: { ...saved, baseline: target.baseline } };
  // Pi can append abort messages after we yield. Preserve the exact pre-effect transcript.
  await saveTranscript(manager, runDir, id + ".jsonl");
  await transaction(client, async (connection) => {
    const { rowCount } = await connection.query(`
      UPDATE p1_runs SET approval=$2, approval_decision=NULL, approval_executing=false, approval_resume=NULL
      WHERE id=$1 AND status='running' AND NOT cancel_requested`,
    [run.id, approval]);
    if (!rowCount) throw new Error("Approval unavailable");
    if (replaces) await appendRunEvent(connection, run.id, approvalOutcome(replaces, "changed"));
    await appendRunEvent(connection, run.id, { approval: publicApproval(approval) });
  });
  if (run.approval) await rm(join(runDir, run.approval.id + ".jsonl"), { force: true });
  const previousResult = run.approval_resume?.id ?? (!replaces && run.approval?.id);
  if (previousResult) await rm(join(runDir, previousResult + ".result.jsonl"), { force: true });
}

export async function consumeApproval(client, run) {
  const { rowCount } = await client.query(`
    UPDATE p1_runs SET approval_executing=true
    WHERE id=$1 AND approval->>'id'=$2 AND approval_decision='approve' AND NOT approval_executing
      AND NOT cancel_requested AND NOT approval_revoked
      AND (approval->>'expiresAt')::timestamptz > clock_timestamp()`, [run.id, run.approval.id]);
  return rowCount === 1;
}

export async function checkpointApprovalResult({ client, run, runDir, manager, saved }) {
  const id = run.approval.id;
  await saveTranscript(manager, runDir, id + ".result.jsonl");
  // Publish the known result and its immutable transcript together.
  await transaction(client, async (connection) => {
    const { rowCount } = await connection.query(`
      UPDATE p1_runs SET approval=NULL, approval_decision=NULL, approval_executing=false,
        approval_resume=$3::jsonb || jsonb_build_object('answer', answer, 'thinking', thinking,
          'chatArtifactIds', ARRAY(SELECT id FROM p5_chat_artifact_staging WHERE run_id=$1))
      WHERE id=$1 AND approval->>'id'=$2 AND approval_executing`, [run.id, id, { id, saved }]);
    if (!rowCount) throw new Error("Approval result unavailable");
    await appendRunEvent(connection, run.id, approvalOutcome(run.approval, "executed"));
  });
}

export function pendingToolBatch(session, approval) {
  const messages = session.agent.state.messages;
  const index = messages.findLastIndex((message) => message.role === "assistant");
  const calls = messages[index]?.content.filter((entry) => entry.type === "toolCall") ?? [];
  const completed = new Set(messages.slice(index + 1).filter((m) => m.role === "toolResult").map((m) => m.toolCallId));
  if (!calls.some((c) => c.id === approval.callId && c.name === approval.tool &&
    isDeepStrictEqual(c.arguments, approval.args)) || completed.has(approval.callId)) {
    throw new RequestError("approvalChanged", 409);
  }
  return calls.filter((call) => !completed.has(call.id));
}

export function completeToolBatch(session, manager, approval, pending, result) {
  const results = [];
  for (const call of pending) {
    const message = { role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: Date.now(),
      ...(call.id === approval.callId ? { isError: false, ...result } :
        { isError: true, content: [{ type: "text", text: "Deferred while awaiting approval. Request this call again if needed." }] }) };
    manager.appendMessage(message);
    results.push(message);
  }
  session.agent.state.messages = [...session.agent.state.messages, ...results];
}
