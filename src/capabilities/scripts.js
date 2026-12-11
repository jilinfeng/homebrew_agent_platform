import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RequestError } from "../workbench/request.js";
import { readWorkspaceFile, validFileName } from "../workbench/workspaces/files.js";
import { waitForSandbox } from "./sandbox-readiness.js";

const script = "text-summary";
const runnerProtocol = 3;
const readyWindow = 10000;
const runWindow = 45000;

export class ScriptError extends Error {
  constructor(code, exitCode = null) {
    super(code);
    this.exitCode = exitCode;
  }
}

export function validateScriptRequest(input) {
  if (input.scriptId == null && input.scriptInput == null) return { scriptId: null, scriptInput: null };
  if (input.scriptId !== script || !validFileName(input.scriptInput)) throw new RequestError("invalidTask", 400);
  return { scriptId: script, scriptInput: input.scriptInput };
}

async function readMessage(path, max) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > max) throw new ScriptError("scriptFailed");
    const bytes = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > max) throw new ScriptError("scriptFailed");
    return JSON.parse(bytes.subarray(0, offset).toString("utf8"));
  } finally {
    await file.close();
  }
}

export async function scriptSettings() {
  const spool = process.env.P3_SANDBOX_SPOOL;
  if (!spool) return [];
  try {
    const { protocol, at } = await readMessage(join(/* turbopackIgnore: true */ spool, "ready.json"), 256);
    const age = Date.now() - at;
    return protocol === runnerProtocol && Number.isFinite(at) && age >= -2000 && age < readyWindow ? [script] : [];
  } catch {
    return [];
  }
}

export async function draftScript(run, signal, deadline) {
  const spool = process.env.P3_SANDBOX_SPOOL;
  if (run.script_id !== script || !spool || !await waitForSandbox(async () => (await scriptSettings()).length > 0, signal)) {
    throw new ScriptError("scriptUnavailable");
  }
  let text;
  try {
    text = await readWorkspaceFile(run.workspace_id, run.script_input);
  } catch {
    throw new ScriptError("scriptInputUnavailable");
  }
  signal.throwIfAborted();
  const token = randomUUID();
  const request = join(spool, "requests", `${token}.json`);
  const response = join(spool, "responses", `${token}.json`);
  const temporary = `${request}.tmp`;
  const expiresAt = Date.now() + runWindow;
  const { cpuMillis, memoryMiB, pids } = run.limits;
  try {
    await writeFile(temporary, JSON.stringify({ protocol: runnerProtocol, script, expiresAt, text,
      limits: { cpuMillis, memoryMiB, pids }, deadline }), { flag: "wx", mode: 0o600 });
    await rename(temporary, request);
    while (Date.now() < expiresAt) {
      await delay(250, undefined, { signal });
      const reply = await readMessage(response, 2 * 1024 * 1024).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!reply) continue;
      const exitCode = Number.isInteger(reply.exitCode) && reply.exitCode >= 0 && reply.exitCode <= 255
        ? reply.exitCode : null;
      if (reply.status === "resourceMemoryFull") throw new ScriptError(reply.status, exitCode);
      if (reply.status === "timeout") throw new ScriptError("timeout", exitCode);
      if (reply.status !== "ok" || exitCode !== 0 || !Array.isArray(reply.artifacts) || !reply.artifacts.length) {
        throw new ScriptError("scriptFailed", exitCode);
      }
      return { artifacts: reply.artifacts, sources: [], exitCode };
    }
    throw new ScriptError("timeout");
  } finally {
    await Promise.all([request, response, temporary].map((path) => unlink(path).catch(() => {})));
  }
}
