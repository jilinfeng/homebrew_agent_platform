import { saveMemory } from "../src/capabilities/memory.js";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { database, transaction, withDatabaseScope } from "../src/database/client.js";
import { commitArtifacts, stageArtifact } from "../src/workbench/artifacts/artifacts.js";
import { appendRunEvent } from "../src/workbench/chat/chats.js";
import { writeWorkspaceFile } from "../src/workbench/workspaces/files.js";
import { configureContext7 } from "../src/capabilities/mcp.js";
import { briefingArtifact, stageAutomationArtifacts } from "../src/automations/reports.js";

const [mode, ...args] = process.argv.slice(2);
if (mode === "seed") await seed(...args);
else if (mode === "stubs") await stubs(...args);
else throw new Error("Use seed <fixture.json> or stubs <spool> <port>");

async function seed(target) {
  assert.equal(process.env.PGHOST, "127.0.0.1");
  assert.match(process.env.PGDATABASE, /^p5_/);
  assert.ok(process.env.P1_DATA_DIR && process.env.P1_ARTIFACT_DIR);
  const pool = database();
  const fixture = {};
  try {
    for (const label of ["a", "b"]) {
      const { rows: [{ id: userId }] } = await pool.query(
        'SELECT id FROM "user" WHERE email = $1', [`owner-${label}@example.test`],
      );
      const { rows: [{ id: workspaceId }] } = await pool.query(
        "INSERT INTO p1_workspaces(user_id) VALUES ($1) RETURNING id", [userId],
      );
      const ids = Object.fromEntries(["chat", "run", "artifact", "task", "report", "skill", "memory", "scheduled"]
        .map((kind) => [kind, randomUUID()]));
      await writeWorkspaceFile(workspaceId, "same-name.txt", `old workspace ${label}`);
      await configureContext7(workspaceId, { enabled: true, credential: `synthetic-context7-${label}` });
      const legacy = `# Old report ${label}\n`;
      const runDir = join(process.env.P1_DATA_DIR, "pi", workspaceId, ids.chat, ids.run);
      const session = SessionManager.create(join(runDir, "workspace"), join(runDir, "sessions"));
      const timestamp = Date.now();
      session.appendMessage({ role: "user", content: `legacy prompt ${label}`, timestamp });
      session.appendMessage({
        role: "assistant", content: [{ type: "text", text: `legacy answer ${label}` }], timestamp,
        api: "openai-completions", provider: "p0-local", model: "fixture", stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      const sessionFile = relative(process.env.P1_DATA_DIR, session.getSessionFile());
      await transaction(pool, async (client) => {
        await client.query("INSERT INTO p1_sessions(id, workspace_id, title, session_file) VALUES ($1, $2, $3, $4)",
          [ids.chat, workspaceId, `legacy-${label}`, sessionFile]);
        await client.query("INSERT INTO p3_skills(workspace_id, name) VALUES ($1, 'legacy-skill')", [workspaceId]);
        await client.query(`
          INSERT INTO p3_skill_versions(id, workspace_id, name, version, description, instructions, keywords, manual_only, attachments)
          VALUES ($1, $2, 'legacy-skill', '1', 'legacy skill', 'instructions', '{}', false, '{}')`, [ids.skill, workspaceId]);
        await client.query("INSERT INTO p1_runs(id, session_id, model, locale, prompt, skill_version_id, workspace_id) VALUES ($1, $2, 'qwen', 'zh-CN', $3, $4, $5)",
          [ids.run, ids.chat, `legacy prompt ${label}`, ids.skill, workspaceId]);
        await appendRunEvent(client, ids.run, { delta: `legacy answer ${label}` });
        const staged = new Map();
        stageArtifact(staged, { name: "old.md", content: `# Historic artifact ${label}\n` }, ids.artifact);
        await commitArtifacts(client, { id: ids.run, workspace_id: workspaceId, session_id: ids.chat }, staged);
        await appendRunEvent(client, ids.run, { status: "completed" }, { status: "completed" });
        await client.query(`
          INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, skill_version_id)
          VALUES ($1, $2, 'Legacy task', 'Legacy topic', 'qwen', 'manual', 'Asia/Shanghai', $3)`, [ids.task, workspaceId, ids.skill]);
        await client.query(`
          INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, fire_at)
          VALUES ($1, $2, 'Legacy scheduled task', '', 'qwen', 'once', 'Asia/Shanghai', '2099-01-01T01:00:00Z')`,
        [ids.scheduled, workspaceId]);
        await client.query(`
          INSERT INTO p2_runs(id, workspace_id, task_id, chat_id, title, topic, model, source, status)
          VALUES ($1, $2, $3, $4, 'Old report', 'Legacy topic', 'qwen', 'manual', 'completed')`,
        [ids.report, workspaceId, ids.task, ids.chat]);
        const reportRun = { id: ids.report, workspace_id: workspaceId };
        await commitArtifacts(client, reportRun, stageAutomationArtifacts(reportRun, [briefingArtifact(reportRun, legacy)]));
      });
      ids.memory = (await withDatabaseScope({ workspaceId }, () => saveMemory(workspaceId, null, {
        kind: "fact", title: `legacy memory ${label}`, content: "old memory",
      }))).id;
      fixture[label] = { ...ids, workspaceId, userId, sessionFile,
        sessionDigest: createHash("sha256").update(await readFile(join(process.env.P1_DATA_DIR, sessionFile))).digest("hex") };
    }
    await mkdir(dirname(resolve(target)), { recursive: true });
    await writeFile(target, JSON.stringify(fixture, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } finally {
    await pool.end();
  }
}

async function stubs(spool, port, mode) {
  const requests = join(resolve(spool), "requests");
  const responses = join(resolve(spool), "responses");
  await Promise.all([requests, responses].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const deliveries = new Map();
  const server = createServer(async (request, response) => {
    const fixture = /^\/test\/feishu\/([a-z0-9-]+)(\/control)?$/.exec(request.url);
    if (fixture) {
      const [, id, control] = fixture;
      const recipient = deliveries.get(id) ?? { modes: [], records: [] };
      deliveries.set(id, recipient);
      if (request.method === "GET" && control) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(recipient.records));
        return;
      }
      if (request.method !== "POST") return response.writeHead(405).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks));
      if (control) {
        recipient.modes = data.modes;
        response.writeHead(204).end();
        return;
      }
      const behavior = recipient.modes.shift() ?? "ok";
      const signature = createHmac("sha256", `${data.timestamp}\nsynthetic-w4-signing-secret`).digest("base64");
      recipient.records.push({ text: data.content?.text, signed: data.sign === signature, behavior });
      if (behavior === "timeout" || behavior === "interrupted") return;
      if (behavior === "httpLimited") return response.writeHead(429).end();
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ code: behavior === "limited" ? 11232 : 0 }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, messages, tools, max_tokens: maxTokens, max_completion_tokens: maxCompletionTokens } = JSON.parse(Buffer.concat(chunks));
    const userAt = messages.findLastIndex(({ role }) => role === "user");
    const original = messages[userAt]?.content;
    const prompt = typeof original === "string" ? original : original?.map(({ text }) => text).join("") ?? "";
    if (prompt === "W4 synthetic chat failure") {
      response.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
      return;
    }
    const results = messages.slice(userAt + 1).filter(({ role }) => role === "tool");
    const publish = prompt.includes("publish test file");
    const sandbox = tools?.some(({ function: tool }) => tool.name === "write");
    response.writeHead(200, { "content-type": "text/event-stream" });
    const head = { id: "p5-test", object: "chat.completion.chunk", created: 1, model };
    const send = (delta, finish_reason = null) =>
      response.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send({ role: "assistant" });
    let steps = [];
    let final = "P5 synthetic reply";
    if (prompt.startsWith("P5 A2 binding ")) {
      const binding = prompt.slice("P5 A2 binding ".length);
      const expected = { a: "synthetic-model-a", rotated: "synthetic-model-a-a2", b: "synthetic-model-b" }[binding];
      final = expected && request.headers.authorization === `Bearer ${expected}` ? "A2 binding verified" : "A2 incorrect binding";
    } else if (prompt.startsWith("P5 sandbox fixture ")) {
      const scenario = JSON.parse(prompt.slice("P5 sandbox fixture ".length));
      steps = scenario.steps;
      const passed = scenario.account === "a" || scenario.account === "b";
      const text = (item) => typeof item.content === "string" ? item.content : item.content?.map(({ text }) => text).join("");
      const mismatch = results.findIndex((item, index) => steps[index]?.expect !== undefined && !text(item)?.includes(steps[index].expect));
      const authorized = request.headers.authorization === `Bearer synthetic-model-${scenario.account}`;
      const searched = steps.slice(0, results.length).some((step) => step.name === "memory_search");
      const hasTools = scenario.present?.every((name) => {
        const visible = tools?.some(({ function: tool }) => tool.name === name);
        return searched && name === "memory_search" ? !visible : visible;
      }) ?? true;
      const lacksTools = scenario.absent?.every((name) => !tools?.some(({ function: tool }) => tool.name === name)) ?? true;
      const marker = "w6-private-marker";
      const memoryOk = (!scenario.requireMemory || results.length > 0 || messages.some((m) =>
        ["system", "developer"].includes(m.role) && text(m)?.includes(marker))) &&
        (!scenario.noMemory || !JSON.stringify(messages).includes(marker));
      if (!passed || !authorized || mismatch >= 0 || !hasTools || !lacksTools || !memoryOk) {
        const detail = mismatch < 0 ? "" : " " + steps[mismatch].name + " returned " + text(results[mismatch])?.slice(0, 240);
        steps = [];
        final = `P5 fixture failed: auth=${authorized}, tools=${hasTools && lacksTools}${detail}`;
      } else {
        final = "P5 sandbox scenario passed";
        if (results.length === 1 && /^[a-z-]+$/.test(scenario.marker ?? "")) {
          await writeFile(join(spool, `fixture-${scenario.marker}`), "ready");
        }
        if (results.length === steps.length) {
          if (scenario.replyPrefix) send({ content: scenario.replyPrefix });
          if (scenario.finishDelay) await delay(scenario.finishDelay);
        }
      }
    } else if (publish) {
      steps = sandbox ? [
        { name: "write", args: { name: "p5-example.md", content: "# P5 synthetic artifact" } },
        { name: "publish_artifact", args: { path: "p5-example.md", name: "p5-example.md" } },
      ] : [{ name: "publish_artifact", args: { name: "p5-example.md", content: "# P5 synthetic artifact" } }];
    } else if (prompt.includes("legacy history") && !messages.some(({ content }) => JSON.stringify(content).includes("legacy answer"))) {
      final = "P5 legacy history missing";
    } else if (prompt === "A3 reported model usage") {
      final = `A3 provider output limit ${maxTokens ?? maxCompletionTokens}`;
    }
    if (prompt.includes("slow test")) {
      send({ content: "First authorised chunk" });
      await delay(5000);
    }
    const step = steps[results.length];
    if (step) {
      if (step.delay) await delay(step.delay);
      send({ tool_calls: [{ index: 0, id: step.callId ?? `p5_tool_${results.length}`, type: "function", function: {
        name: step.name, arguments: JSON.stringify(step.args ?? {}),
      } }] });
    } else {
      send({ content: final });
    }
    send({}, step ? "tool_calls" : "stop");
    if (prompt === "A3 reported model usage") {
      response.write(`data: ${JSON.stringify({ ...head, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(Number(port), "127.0.0.1");
  if (mode === "model-only") return;
  const seen = new Set();
  for (;;) {
    const now = Date.now();
    await writeFile(join(spool, "ready.tmp"), JSON.stringify({ protocol: 3, at: now }));
    await rename(join(spool, "ready.tmp"), join(spool, "ready.json"));
    for (const name of await readdir(requests)) {
      if (!name.endsWith(".json") || seen.has(name)) continue;
      const input = await readFile(join(requests, name), "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (input === null) continue;
      seen.add(name);
      const { text } = JSON.parse(input);
      const artifact = { name: "text-summary.md", content: "# Synthetic input\n" + text };
      await writeFile(join(responses, name + ".tmp"), JSON.stringify({ status: "ok", exitCode: 0, artifacts: [artifact] }));
      await rename(join(responses, name + ".tmp"), join(responses, name));
    }
    await delay(250);
  }
}
