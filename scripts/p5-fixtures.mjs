import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [mode, ...args] = process.argv.slice(2);
if (mode === "seed") await seed(...args);
else if (mode === "stubs") await stubs(...args);
else throw new Error("Use seed <baseline-checkout> <fixture.json> or stubs <spool> <port>");

async function seed(baseline, target) {
  assert.equal(process.env.PGHOST, "127.0.0.1");
  assert.match(process.env.PGDATABASE, /^p5_/);
  assert.ok(process.env.P1_DATA_DIR && process.env.P1_ARTIFACT_DIR);
  const old = (filename) => import(pathToFileURL(resolve(baseline, "src", filename)).href);
  const [{ database, transaction }, { personalWorkspace, appendRunEvent }, { writeWorkspaceFile, fileDirectory },
    { commitArtifacts, stageArtifact }, { configureContext7 }] = await Promise.all([
    old("p1/database.js"), old("p1/chats.js"), old("p1/files.js"), old("p1/artifacts.js"), old("p3/mcp.js"),
  ]);
  const pool = database();
  const fixture = {};
  try {
    for (const label of ["a", "b"]) {
      const { rows: [{ id: userId }] } = await pool.query(
        'SELECT id FROM "user" WHERE email = $1', [`owner-${label}@example.test`],
      );
      const workspaceId = await personalWorkspace(userId);
      const ids = Object.fromEntries(["chat", "run", "artifact", "task", "report", "skill", "memory"]
        .map((kind) => [kind, randomUUID()]));
      await writeWorkspaceFile(workspaceId, "same-name.txt", `old workspace ${label}`);
      await configureContext7(workspaceId, { enabled: true, credential: `synthetic-context7-${label}` });
      const legacy = `# Old report ${label}\n`;
      const reports = join(await fileDirectory(workspaceId), "reports");
      await mkdir(reports, { recursive: true, mode: 0o700 });
      await writeFile(join(reports, ids.report + ".md"), legacy, { mode: 0o600 });
      await transaction(pool, async (client) => {
        await client.query("INSERT INTO p1_sessions(id, workspace_id, title) VALUES ($1, $2, $3)", [ids.chat, workspaceId, `legacy-${label}`]);
        await client.query("INSERT INTO p3_skills(workspace_id, name) VALUES ($1, 'legacy-skill')", [workspaceId]);
        await client.query(`
          INSERT INTO p3_skill_versions(id, workspace_id, name, version, description, instructions, keywords, manual_only, attachments)
          VALUES ($1, $2, 'legacy-skill', '1', 'legacy skill', 'instructions', '{}', false, '{}')`, [ids.skill, workspaceId]);
        await client.query("INSERT INTO p1_runs(id, session_id, model, locale, prompt, skill_version_id) VALUES ($1, $2, 'qwen', 'zh-CN', $3, $4)",
          [ids.run, ids.chat, `legacy prompt ${label}`, ids.skill]);
        await appendRunEvent(client, ids.run, { delta: `legacy answer ${label}` });
        const staged = new Map();
        stageArtifact(staged, { name: "old.md", content: `# Historic artifact ${label}\n` }, ids.artifact);
        await commitArtifacts(client, { id: ids.run, workspace_id: workspaceId, session_id: ids.chat }, staged);
        await appendRunEvent(client, ids.run, { status: "completed" }, { status: "completed" });
        await client.query(`
          INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, skill_version_id)
          VALUES ($1, $2, 'Legacy task', 'Legacy topic', 'qwen', 'manual', 'Asia/Shanghai', $3)`, [ids.task, workspaceId, ids.skill]);
        await client.query(`
          INSERT INTO p2_runs(id, workspace_id, task_id, chat_id, title, topic, model, source, status, report, report_sha256)
          VALUES ($1, $2, $3, $4, 'Old report', 'Legacy topic', 'qwen', 'manual', 'completed', $5, $6)`,
        [ids.report, workspaceId, ids.task, ids.chat, legacy, createHash("sha256").update(legacy).digest("hex")]);
        await client.query(`INSERT INTO p3_memories(id, workspace_id, kind, title, content)
          VALUES ($1, $2, 'fact', $3, 'old memory')`, [ids.memory, workspaceId, `legacy memory ${label}`]);
      });
      fixture[label] = { ...ids, workspaceId, userId };
    }
    await mkdir(dirname(resolve(target)), { recursive: true });
    await writeFile(target, JSON.stringify(fixture, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } finally {
    await pool.end();
  }
}

async function stubs(spool, port) {
  const requests = join(resolve(spool), "requests");
  const responses = join(resolve(spool), "responses");
  await Promise.all([requests, responses].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, messages } = JSON.parse(Buffer.concat(chunks));
    const last = messages.at(-1);
    const prompt = last.role === "user" ? JSON.stringify(last.content) : "";
    const publish = prompt.includes("publish test file");
    response.writeHead(200, { "content-type": "text/event-stream" });
    const head = { id: "p5-test", object: "chat.completion.chunk", created: 1, model };
    const send = (delta, finish_reason = null) =>
      response.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send({ role: "assistant" });
    if (prompt.includes("slow test")) {
      send({ content: "First authorised chunk" });
      await delay(5000);
    }
    if (publish) {
      send({ tool_calls: [{ index: 0, id: "p5_publish", type: "function", function: {
        name: "publish_artifact", arguments: JSON.stringify({ name: "p5-example.md", content: "# P5 synthetic artifact" }),
      } }] });
    } else {
      send({ content: "P5 synthetic reply" });
    }
    send({}, publish ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  });
  server.listen(Number(port), "127.0.0.1");
  const seen = new Set();
  for (;;) {
    const now = Date.now();
    await writeFile(join(spool, "ready.tmp"), JSON.stringify({ protocol: 2, at: now }));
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
