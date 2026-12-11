import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { database } from "../src/database/client.js";
import { automationBoss } from "../src/automations/queue.js";
import { cronOccurrence, crossedCronMinute } from "../src/automations/cron.js";
import { commitArtifacts } from "../src/workbench/artifacts/artifacts.js";
import { briefingArtifact, preparedAutomationArtifacts, stageAutomationArtifacts } from "../src/automations/reports.js";
import { runCapabilities } from "../src/capabilities/run-capabilities.js";
import { encryptCredential } from "../src/capabilities/credentials.js";

test("a daily schedule at 09:00 Shanghai resolves to 01:00 UTC", () => {
  const [next] = automationBoss().previewSchedule("0 9 * * *", {
    tz: "Asia/Shanghai", from: new Date("2026-12-10T01:01:00Z"), count: 1,
  });
  assert.equal(next.toISOString(), "2026-12-11T01:00:00.000Z");
});

test("Cron queues only an observed minute and only once per active task", () => {
  const boundary = Date.parse("2026-12-10T01:00:00.000Z");
  const before = new Date(boundary - 350);
  const after = new Date(boundary + 650);
  assert.equal(crossedCronMinute(undefined, after), false);
  assert.equal(crossedCronMinute(before, new Date(boundary + 12000)), false);
  assert.equal(crossedCronMinute(after, new Date(boundary + 1600)), false);
  assert.equal(crossedCronMinute(before, after), true);

  const boss = automationBoss();
  const task = { cron: "0 9 * * *", timezone: "Asia/Shanghai", cron_after: before };
  assert.equal(cronOccurrence(boss, task, before, after).getTime(), boundary);
  assert.equal(cronOccurrence(boss, { ...task, cron_after: new Date(boundary) }, before, after), null);
  assert.equal(cronOccurrence(boss, { ...task, cron_after: new Date(boundary + 1) }, before, after), null);
});

test("briefing redelivery preserves one immutable Markdown artifact per run", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-workbench-report-"));
  const previous = process.env.P1_ARTIFACT_DIR;
  process.env.P1_ARTIFACT_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.P1_ARTIFACT_DIR;
    else process.env.P1_ARTIFACT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const run = { id: randomUUID(), workspace_id: randomUUID() };
  const markdown = "# 每日简报\n\n同一次运行。\n";
  const files = [briefingArtifact(run, markdown)];
  const staged = stageAutomationArtifacts(run, files);
  const [[name, { id }]] = staged;
  const directory = join(root, run.workspace_id, "automation", run.id);
  const path = join(directory, id);
  const quotaQueries = async () => ({ rows: [{ limits: {} }] });
  const client = { query: async (sql) => {
    if (sql.includes("INSERT INTO artifacts")) throw new Error("database write interrupted");
    return quotaQueries();
  } };
  await assert.rejects(commitArtifacts(client, run, staged), /database write interrupted/);
  const original = await stat(path);
  const recovered = await commitArtifacts({ query: quotaQueries }, run, preparedAutomationArtifacts({ ...run, artifact_delivery: files }));
  assert.equal(recovered[0].id, id);
  assert.deepEqual(await readdir(directory), [id]);
  assert.equal((await stat(path)).ino, original.ino);
  assert.equal(await readFile(path, "utf8"), markdown);
  const changed = stageAutomationArtifacts(run, [{ name, content: "different contents" }]);
  await assert.rejects(commitArtifacts({ query: quotaQueries }, run, changed), /mismatch/);
  assert.throws(() => preparedAutomationArtifacts(run), /Invalid automation delivery/);
});

test("a briefing recovers a source from its search when the model's selected page fails", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-workbench-briefing-"));
  const environment = {
    P1_DATA_DIR: directory,
    DEEPSEEK_API_KEY: "mock-briefing-key",
    QWEN_BASE_URL: "http://briefing-model.test/v1",
    QWEN_API_KEY: "mock-model-key",
    P3_CREDENTIAL_SECRET: "test-fixture-encryption-secret-only",
  };
  const saved = new Map([...Object.keys(environment), "PI_CODING_AGENT_DIR"].map((name) => [name, process.env[name]]));
  Object.assign(process.env, environment);
  t.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const good = "https://93.184.215.14/reference";
  const missing = "https://93.184.215.14/missing";
  const fetched = [];
  const run = { id: randomUUID(), workspace_id: randomUUID(), model: "qwen", topic: "查 React 官方文档" };
  let turn = 0;
  t.mock.method(database(), "query", async (sql) => ({
    rows: sql.includes("p3_context7") ? [{ enabled: true, credential: null, revision: "initial" }] :
      sql.includes("p5_model_credentials") ? Object.entries({ qwen: "scoped-model-key", deepseek: "scoped-search-key" }).map(([model, key]) =>
        ({ model, ciphertext: encryptCredential(`model:${run.workspace_id}:${model}`, key) })) : [],
  }));
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = JSON.parse(init.body);
    if (url.origin === "https://mcp.context7.com") {
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const result = body.method === "initialize"
        ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Fixture", version: "1" } }
        : { tools: [{ name: "query-docs", description: "Query docs", inputSchema: { type: "object", properties: {} } }] };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }
    if (url.pathname === "/v1/tools/search") {
      assert.equal(init.headers.Authorization, "Bearer scoped-search-key");
      return Response.json({ results: [{ title: "Reference", url: good, summary: "Matched source" }] });
    }
    if (url.pathname === "/v1/tools/fetch") {
      assert.equal(init.headers.Authorization, "Bearer scoped-search-key");
      fetched.push(body.url);
      if (body.url === missing) return Response.json({ error: "missing" }, { status: 404 });
      assert.equal(body.url, good);
      return Response.json({ title: "Reference", content: "# Verified material" });
    }
    assert.equal(url.origin, "http://briefing-model.test");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer scoped-model-key");
    turn++;
    if (turn === 1) {
      assert(body.tools.some(({ function: tool }) => tool.name === "tool_search"));
      assert(!body.tools.some(({ function: tool }) => tool.name.startsWith("mcp__")));
    }
    let delta;
    let finish = "stop";
    if (turn <= 2) {
      const name = turn === 1 ? "web_search" : "fetch_content";
      const args = turn === 1 ? { query: "find the reference" } : { url: missing };
      delta = { tool_calls: [{ index: 0, id: `call-${turn}`, type: "function",
        function: { name, arguments: JSON.stringify(args) } }] };
      finish = "tool_calls";
    } else {
      if (turn === 4) {
        assert.match(JSON.stringify(body.messages.at(-1)), /Verified material/);
        assert.equal(body.tools?.length ?? 0, 0);
      }
      delta = { content: turn === 4 ? "# 有来源的简报" : "# 旧回复" };
    }
    const head = { id: "chatcmpl-briefing", object: "chat.completion.chunk", created: 1, model: body.model };
    const events = [{ role: "assistant" }, delta, {}].map((value, index) =>
      JSON.stringify({ ...head, choices: [{ index: 0, delta: value, finish_reason: index === 2 ? finish : null }] }));
    return new Response(events.map((value) => `data: ${value}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  });

  const { draftBriefing } = await import("../src/automations/briefing.js");
  const capabilities = await runCapabilities(run.workspace_id, run.topic);
  const report = await draftBriefing(run, new AbortController(), capabilities);
  assert.deepEqual(fetched, [missing, good]);
  assert.deepEqual(report.sources, [{ title: "Reference", url: good }]);
  assert.match(report.markdown, /有来源的简报/);
  assert.doesNotMatch(report.markdown, /旧回复/);
});
