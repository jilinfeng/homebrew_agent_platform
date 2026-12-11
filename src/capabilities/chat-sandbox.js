import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Type from "typebox";
import { RequestError, uuid } from "../workbench/request.js";
import { getArtifact, readArtifact } from "../workbench/artifacts/artifacts.js";
import { stageChatFile, stagedChatFile } from "../workbench/artifacts/chat-staging.js";
import { listFiles, saveWorkspaceFile, workspaceFileSnapshot } from "../workbench/workspaces/files.js";

const protocol = 2;
const maxMessage = 2 * 1024 * 1024;
const name = Type.String({ minLength: 1, maxLength: 120 });
const path = Type.String({ minLength: 1, maxLength: 512 });
const content = Type.String({ maxLength: 256 * 1024 });
export const chatSandboxEnabled = () => process.env.P5_CHAT_SANDBOX !== "0";

async function message(path, limit = maxMessage) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("Invalid sandbox response");
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error("Invalid sandbox response");
    return JSON.parse(bytes.subarray(0, size).toString("utf8"));
  } finally {
    await file.close();
  }
}

async function exchange(runId, operation, payload, signal) {
  const spool = process.env.P3_SANDBOX_SPOOL;
  if (!spool || !uuid.test(runId)) throw new RequestError("chatSandboxUnavailable", 503);
  const token = `${runId.replaceAll("-", "")}.${randomUUID().replaceAll("-", "")}.json`;
  const request = join(spool, "chat-requests", token);
  const response = join(spool, "chat-responses", token);
  const temporary = request + ".tmp";
  const expiresAt = Date.now() + 25000;
  const envelope = JSON.stringify({ protocol, expiresAt, operation, payload });
  if (Buffer.byteLength(envelope) > maxMessage) throw new RequestError("fileTooLarge", 400);
  try {
    signal?.throwIfAborted();
    await writeFile(temporary, envelope, { flag: "wx", mode: 0o600 });
    await rename(temporary, request);
    while (Date.now() < expiresAt) {
      signal?.throwIfAborted();
      const data = await message(response).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (data) return data;
      await delay(100, undefined, { signal });
    }
    throw new Error("Sandbox response expired");
  } catch {
    throw new RequestError("chatSandboxUnavailable", 503);
  } finally {
    // A request still on disk with no response can be picked up by the supervisor.
    const removed = await unlink(request).then(() => true, ({ code }) => code === "ENOENT");
    await unlink(temporary).catch(() => {});
    if (removed) await unlink(response).catch(() => {});
  }
}

export async function closeChatSandbox(client, runId) {
  const { rows: [{ slot }] } = await client.query("SELECT workbench_scope.chat_sandbox_slot($1) AS slot", [runId]);
  if (slot === "none") return false;
  if (slot === "active" && (await exchange(runId, "close")).status !== "closed") {
    throw new RequestError("chatSandboxUnavailable", 503);
  }
  await client.query("SELECT workbench_scope.chat_sandbox_slot($1, true)", [runId]);
  return slot === "active";
}

export async function cleanupChatSandbox({ id, tenant_id: tenant, workspace_id: workspace }) {
  if ((await exchange(id, "cleanup", { tenant, workspace })).status !== "cleaned") {
    throw new RequestError("chatSandboxUnavailable", 503);
  }
}

export function chatSandboxTools({ run, client, signal, onQueue, prepareWork, imported = new Map(), review = {} }) {
  let ready = false;
  let unusable = false;
  let tail = Promise.resolve();

  async function authorize(connection = client) {
    signal.throwIfAborted();
    const { rows: [state] } = await connection.query(`
      SELECT status = 'running' AND NOT cancel_requested AND workbench_scope.run_allowed(actor_id) AS allowed
      FROM p1_runs WHERE id = $1`, [run.id]);
    if (!state?.allowed) throw new RequestError("chatSandboxUnauthorized", 403);
  }

  async function start() {
    if (unusable) throw new RequestError("chatSandboxUnavailable", 503);
    if (ready) return;
    const spool = process.env.P3_SANDBOX_SPOOL;
    const heartbeat = spool && await message(join(spool, "ready.json"), 512).catch(() => null);
    if (!heartbeat || heartbeat.chatProtocol !== protocol || !Number.isFinite(heartbeat.at) ||
        Math.abs(Date.now() - heartbeat.at) >= 10000) throw new RequestError("chatSandboxUnavailable", 503);
    let queued = false;
    for (;;) {
      await authorize();
      const { rows: [{ slot }] } = await client.query("SELECT workbench_scope.reserve_chat_sandbox($1) AS slot", [run.id]);
      if (slot === "active") break;
      if (slot === "limited") {
        await onQueue("limited");
        throw new RequestError("chatSandboxQuotaExceeded", 429);
      }
      if (slot !== "queued") throw new RequestError("chatSandboxUnauthorized", 403);
      if (!queued) await onQueue("queued");
      queued = true;
      await delay(200, undefined, { signal });
    }
    try {
      const work = await prepareWork?.();
      const scope = { tenant: run.tenant_id, workspace: run.workspace_id, session: run.session_id,
        project: run.project_id, git: work?.git };
      const operation = run.approval || run.approval_resume ? "resume" : "start";
      if ((await exchange(run.id, operation, scope, signal)).status !== "ready") throw new Error("Sandbox failed to start");
      ready = true;
      if (queued) await onQueue("active");
    } catch {
      unusable = true;
      throw new RequestError("chatSandboxUnavailable", 503);
    }
  }

  async function action(operation, args) {
    await authorize();
    await start();
    await authorize();
    let result;
    try {
      result = await exchange(run.id, operation, { ...args, operation }, signal);
      if (result.status !== "ok" && result.status !== "toolError") throw new Error("Sandbox failed");
    } catch {
      // The host may have already executed a command when the response was lost.
      unusable = true;
      throw new RequestError("chatSandboxUnavailable", 503);
    }
    if (result.status === "toolError") throw new Error(result.message);
    if (result.timedOut) unusable = true;
    return result;
  }

  review.start = start;
  review.inspect = (name) => action("inspect", { name }).then((result) => result.content);
  review.fingerprint = () => action("fingerprint", {}).then((result) => result.version);
  review.export = (name) => action("export", { name }).then((result) => result.content);

  function tool(toolName, description, properties, execute) {
    return {
      name: toolName, label: toolName, description,
      parameters: Type.Object(properties, { additionalProperties: false }),
      execute(callId, args) {
        const pending = tail.then(async () => {
          await authorize();
          const result = await execute(args, callId);
          return { content: [{ type: "text", text: result }] };
        });
        tail = pending.catch(() => {});
        return pending;
      },
    };
  }

  const workspace = run.workspace_id;
  return [
    tool("read", "Read UTF-8 text from a relative workspace path, /tmp or /output.", { name: path },
      async (args) => (await action("read", args)).content),
    tool("write", "Write UTF-8 text in /work, /tmp or /output. Project working files in /work persist across turns.",
      { name: path, content }, async (args) => { await action("write", { ...args, expected: review.expected }); return args.name; }),
    tool("edit", "Replace exactly one occurrence of text in this chat run's file.", { name: path, oldText: content, newText: content },
      async (args) => { await action("edit", { ...args, expected: review.expected }); return args.name; }),
    tool("bash", "Execute Bash in this chat run's offline sandbox and return bounded output and an exit code.",
      { command: Type.String({ minLength: 1, maxLength: 8192 }) }, async (args) => {
        const { stdout, stderr, exitCode, timedOut } = await action("bash", { ...args, expected: review.expected });
        return JSON.stringify({ stdout, stderr, exitCode, timedOut });
      }),
    tool("list_workspace_files", "List text files available for explicit import.", {}, async () => JSON.stringify(await listFiles(workspace))),
    tool("import_workspace_file", "Copy a workspace file into this run by exact name.", { name }, async (args) => {
      const { content, version } = await workspaceFileSnapshot(workspace, args.name);
      await action("import", { name: args.name, content });
      imported.set(args.name, version);
      return args.name;
    }),
    tool("import_artifact", "Copy a completed artifact from this workspace into this run by its artifact ID.",
      { id: Type.String({ pattern: uuid.source }), name }, async ({ id, name }) => {
        const artifact = await getArtifact(workspace, id);
        if (run.project_id && artifact.project_id && artifact.project_id !== run.project_id) {
          throw new RequestError("notFound", 404);
        }
        const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readArtifact(artifact));
        await action("import", { name, content });
        return name;
      }),
    tool("save_workspace_file", "Request approval to save a run file in the workspace. Use only when the user explicitly asks to save it there. Import an existing workspace file before updating it.",
      { path, name }, async ({ path, name }) => {
        const { content } = await action("export", { name: path });
        if (review.expectedContent !== undefined && content !== review.expectedContent) throw new RequestError("approvalChanged", 409);
        const version = await saveWorkspaceFile(workspace, name, content, {
          expectedVersion: imported.get(name) ?? null, client, authorize,
        });
        imported.set(name, version);
        return name;
      }),
    tool("publish_artifact", "Attach a snapshot of a complete sandbox file by path and download name.",
      { path, name }, async ({ path, name }, callId) => {
        const previous = await stagedChatFile(client, run.id, callId);
        if (previous) return `${previous.name} is staged for download. Artifact ID: ${previous.id}.`;
        const { content } = await action("export", { name: path });
        const { id } = await stageChatFile(client, run, callId, { name, content }, authorize);
        return `${name} is staged for download. Artifact ID: ${id}.`;
      }),
  ];
}
