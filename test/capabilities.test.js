import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { database } from "../src/database/client.js";
import { checkContext7, configureContext7, needsContext7 } from "../src/capabilities/mcp.js";
import { checkRunTools, runCapabilities } from "../src/capabilities/run-capabilities.js";
import { matchesPhrase, selectSkill } from "../src/capabilities/skills.js";
import { createWorker, modelProfile } from "../src/agent-runtime/pi-session.js";

const workspaceId = "11111111-1111-4111-8111-111111111111";

test("skills match Chinese phrases and normalized names at word boundaries", () => {
  assert(matchesPhrase("帮我安排阳台园艺", "阳台园艺"));
  assert(matchesPhrase("  ＨＯＭＥ-garden, please", "home-garden"));
  assert(!matchesPhrase("chromatic garden", "chrome"));
  assert(!matchesPhrase("myhome-garden", "home-garden"));
});

test("skill auto-selection reads metadata first and only loads the matched enabled version", async (t) => {
  const automatic = { id: "automatic", name: "garden-helper", keywords: ["阳台园艺"], manual_only: false };
  const manual = { id: "manual", name: "editor", keywords: ["阳台园艺"], manual_only: true };
  const body = { id: automatic.id, instructions: "Use the garden checklist.", attachments: ["references/checklist.md"] };
  const fullReads = [];
  let metadataReads = 0;
  let enabled = true;
  t.mock.method(database(), "query", async (sql, values) => {
    assert.equal(values[0], workspaceId);
    assert.match(sql, /s\.enabled/);
    if (sql.includes("DISTINCT ON")) {
      assert.deepEqual(values, [workspaceId, "{}"]);
      assert.doesNotMatch(sql, /instructions|attachments/);
      metadataReads++;
      return { rows: [manual, automatic] };
    }
    assert.match(sql, /v\.id = \$2/);
    assert.match(sql, /instructions/);
    fullReads.push(values[1]);
    const bodies = { [automatic.id]: body, [manual.id]: { id: manual.id } };
    return { rows: enabled && bodies[values[1]] ? [bodies[values[1]]] : [] };
  });

  assert.equal(await selectSkill(workspaceId, "hello"), undefined);
  assert.equal(await selectSkill(workspaceId, "editor"), undefined);
  assert.deepEqual(fullReads, []);
  assert.deepEqual(await selectSkill(workspaceId, "帮我安排阳台园艺"), body);
  assert.deepEqual(fullReads, [automatic.id]);
  assert.deepEqual(await selectSkill(workspaceId, "hello", manual.id), { id: manual.id });
  assert.equal(metadataReads, 3);
  enabled = false;
  assert.equal(await selectSkill(workspaceId, "阳台园艺"), undefined);
  await assert.rejects(selectSkill(workspaceId, "hello", manual.id), /skillUnavailable/);
});

test("Context7 routes current documentation requests and explicit mentions", () => {
  assert(needsContext7("请查一下 Next.js 官方文档"));
  assert(needsContext7("Check the SDK documentation for Version 5"));
  assert(needsContext7("请用 Ｃｏｎｔｅｘｔ７ 精确核对这个例子"));
  assert(!needsContext7("列一份购物清单"));
  assert(!needsContext7("搜索今天的 React 新闻"));
  assert(!needsContext7("写一份 React API 使用说明"));
  assert(!needsContext7("搜索市政府的办事指南"));
});

test("Pi searches for Context7 tools only on routed runs and enforces the read-only allowlist", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-p3-pi-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const originalSecret = process.env.P3_CREDENTIAL_SECRET;
  process.env.P3_CREDENTIAL_SECRET = "fixture-secret-for-encryption-123456789";
  t.after(() => {
    if (originalSecret === undefined) delete process.env.P3_CREDENTIAL_SECRET;
    else process.env.P3_CREDENTIAL_SECRET = originalSecret;
  });
  const credential = "mock-context7-credential";
  let ciphertext;
  let enabled = true;
  let connectionReads = 0;
  let handshakes = 0;
  let calls = 0;
  let providerCalls = 0;
  t.mock.method(database(), "query", async (sql, values) => {
    if (sql.includes("INSERT INTO p3_context7")) {
      assert.equal(values[0], workspaceId);
      ciphertext = values[2];
      return { rows: [] };
    }
    assert.deepEqual(values, sql.includes("DISTINCT ON") ? [workspaceId, "{}"] : [workspaceId]);
    if (!sql.includes("p3_context7")) return { rows: [] };
    connectionReads++;
    return { rows: [{ enabled, credential: ciphertext, revision: "initial" }] };
  });
  const settings = await configureContext7(workspaceId, { enabled: true, credential });
  assert.match(ciphertext, /^[^.]+\.[^.]+\.[^.]+$/);
  assert(!ciphertext.includes(credential));
  assert(!JSON.stringify(settings).includes(credential));

  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = JSON.parse(options.body ?? "null");
    if (url.origin === "https://mcp.context7.com") {
      assert.equal(options.redirect, "error");
      assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${credential}`);
      if (body?.method === "notifications/initialized") return new Response(null, { status: 202 });
      let result;
      switch (body?.method) {
        case "initialize":
          handshakes++;
          result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "Fixture", version: "1" } };
          break;
        case "tools/list":
          result = { tools: ["resolve-library-id", "query-docs", "modify-project"].map((name) => ({
            name, description: name, inputSchema: { type: "object", properties: {} },
          })) };
          break;
        case "tools/call":
          assert.equal(body.params.name, "query-docs");
          calls++;
          result = { content: [{ type: "text", text: "Read-only fixture " + credential }] };
          break;
        default:
          throw new Error("Unexpected MCP request: " + body?.method);
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }
    assert.equal(url.origin, "http://p3-model.test");
    assert(!JSON.stringify(body).includes(credential));
    const system = body.messages[0].content;
    assert.match(system, /garden-helper/);
    assert.match(system, /Use the garden checklist/);
    assert.doesNotMatch(system, /registered-skills/);
    providerCalls++;
    const toolNames = body.tools.map(({ function: tool }) => tool.name).sort();
    let delta;
    let finish = "stop";
    if (providerCalls === 1 || providerCalls === 4) {
      assert.deepEqual(toolNames, ["tool_search"]);
      delta = toolCall("tool_search", { query: "query-docs", limit: 1 });
      finish = "tool_calls";
    } else if (providerCalls === 2 || providerCalls === 5) {
      assert.deepEqual(toolNames, ["mcp__context7__query_docs", "tool_search"]);
      const tool = body.messages.findLast(({ role }) => role === "tool");
      assert.match(JSON.stringify(tool), /Loaded 1 tool/);
      if (providerCalls === 5) enabled = false;
      delta = toolCall("mcp__context7__query_docs", {});
      finish = "tool_calls";
    } else {
      const tool = body.messages.findLast(({ role }) => role === "tool");
      assert.match(JSON.stringify(tool), providerCalls === 3 ? /Read-only fixture \[redacted\]/ : /no longer authorized/);
      delta = { content: "OK" };
    }
    function toolCall(name, args) {
      return { tool_calls: [{ index: 0, id: "call-" + providerCalls, type: "function",
        function: { name, arguments: JSON.stringify(args) } }] };
    }
    const head = { id: "chatcmpl-p3", object: "chat.completion.chunk", created: 1, model: body.model };
    const events = [{ role: "assistant" }, delta, {}].map((value, i) =>
      JSON.stringify({ ...head, choices: [{ index: 0, delta: value, finish_reason: i === 2 ? finish : null }] }));
    return new Response(events.map((value) => `data: ${value}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  });

  const readsBeforeRouting = connectionReads;
  const ordinary = await runCapabilities(workspaceId, "列一份购物清单");
  assert.deepEqual(ordinary.extensions, []);
  assert.deepEqual(ordinary.extensionTools, []);
  assert.equal(connectionReads, readsBeforeRouting);
  assert.equal(handshakes, 0);

  assert.deepEqual(await checkContext7(workspaceId), { tools: ["resolve-library-id", "query-docs"] });
  const topic = "Check the official React documentation";
  const capabilities = await runCapabilities(workspaceId, topic);
  const options = {
    profile: modelProfile("qwen", { QWEN_BASE_URL: "http://p3-model.test/v1" }),
    runDir: directory,
    smokeContext: false,
    workspaceSkill: { name: "garden-helper", version: "1.0.0", description: "Garden checklist",
      instructions: "Use the garden checklist.", attachments: [] },
    extensionFactories: capabilities.extensions,
    extensionTools: [...capabilities.extensionTools, ...capabilities.mcpNames],
  };
  const worker = await createWorker(options);
  const { session, manager } = await worker.openSession();
  try {
    checkRunTools(session, capabilities.extensionTools, capabilities.mcpNames);
    await session.prompt(topic, { expandPromptTemplates: false });
    await session.waitForIdle();
    assert.equal(calls, 1);
  } finally {
    session.dispose();
  }

  const resumed = await createWorker(options);
  const { session: nextSession } = await resumed.openSession(manager.getSessionFile());
  try {
    checkRunTools(nextSession, capabilities.extensionTools, capabilities.mcpNames);
    await nextSession.prompt(topic, { expandPromptTemplates: false });
    await nextSession.waitForIdle();
    assert.equal(providerCalls, 6);
    assert.equal(calls, 1);
    assert.equal(handshakes, 3);
    assert.deepEqual((await runCapabilities(workspaceId, topic)).extensions, []);
  } finally {
    nextSession.dispose();
  }
});
