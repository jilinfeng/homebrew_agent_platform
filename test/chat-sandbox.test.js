import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chatSandboxEnabled, chatSandboxTools } from "../src/capabilities/chat-sandbox.js";
import { createWorker, modelProfile } from "../src/agent-runtime/pi-session.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a Pi session with an unavailable sandbox cannot fall back to built-in file or shell tools", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "p5-unavailable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.P3_SANDBOX_SPOOL;
  const enabled = process.env.P5_CHAT_SANDBOX;
  delete process.env.P5_CHAT_SANDBOX;
  assert.equal(chatSandboxEnabled(), true);
  process.env.P3_SANDBOX_SPOOL = join(root, "absent-spool");
  t.after(() => {
    if (previous === undefined) delete process.env.P3_SANDBOX_SPOOL;
    else process.env.P3_SANDBOX_SPOOL = previous;
    if (enabled !== undefined) process.env.P5_CHAT_SANDBOX = enabled;
  });
  const marker = join(root, "marker.txt");
  await writeFile(marker, "outside scope");
  const tools = chatSandboxTools({
    run: { id: randomUUID(), workspace_id: randomUUID() },
    client: { query: async () => ({ rows: [{ allowed: true }] }) },
    signal: new AbortController().signal,
  });
  const worker = await createWorker({
    runDir: root, profile: modelProfile("qwen", {}), tools,
  });
  const { session } = await worker.openSession();
  try {
    assert.deepEqual(session.getActiveToolNames().toSorted(), tools.map(({ name }) => name).toSorted());
    for (const tool of tools) assert.equal(session.getToolDefinition(tool.name), tool);
    await assert.rejects(session.getToolDefinition("read").execute("read", { name: marker }), /chatSandboxUnavailable/);
    await assert.rejects(session.getToolDefinition("bash").execute("bash", { command: "printf 'sandbox only'" }), /chatSandboxUnavailable/);
    await assert.rejects(session.getToolDefinition("save_workspace_file").execute("save", { path: "draft.txt", name: "draft.txt" }), /chatSandboxUnavailable/);
    assert.equal(await readFile(marker, "utf8"), "outside scope");
  } finally {
    session.dispose();
  }
});
