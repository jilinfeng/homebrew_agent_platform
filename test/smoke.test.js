import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { runModelSmoke, runWebSmoke } from "../scripts/smoke.mjs";
import { loadDeepSeekWebExtension } from "../src/agent-runtime/web/web-access.js";
import { createWorker, modelProfile } from "../src/agent-runtime/pi-session.js";
import { collectTurnUsage } from "../src/agent-runtime/turn-usage.js";

const reasoning = "Use the requested read-only tool.";
const sourceUrl = "https://93.184.215.14/search-and-fetch";
const markdown = "# DeepSeek Web Tools\n\nSearch returns sources. Fetch returns a separate Markdown response.";

test("GLM defaults to the China Coding Plan endpoint and credential", () => {
  const profile = modelProfile("glm", {});
  assert.equal(profile.baseUrl, "https://open.bigmodel.cn/api/coding/paas/v4");
  assert.equal(profile.keyName, "ZAI_CODING_CN_API_KEY");
});

function simulateModel(request, response) {
  const { model, messages, tools } = request;
  const last = messages.at(-1);
  const chunks = [];
  let finishReason = "stop";
  if (last.role === "tool") {
    if (model === "deepseek-flash" && tools?.length &&
        messages.at(-2)?.reasoning_content !== reasoning) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Missing reasoning_content" } }));
      return;
    }
    const marker = JSON.stringify(last.content).match(/p0-[a-f0-9]{16}/)?.[0];
    chunks.push({ content: marker ?? "OK" });
  } else if (tools?.length === 1 && ["web_search", "fetch_content"].includes(tools[0].function.name)) {
    const tool = tools[0].function;
    const search = tool.name === "web_search";
    assert.deepEqual(Object.keys(tool.parameters.properties), [search ? "query" : "url"]);
    const args = search ? { query: "DeepSeek Search and Fetch official API documentation" } : { url: sourceUrl };
    chunks.push({
      tool_calls: [{ index: 0, id: `call_${tool.name}`, type: "function", function: {
        name: tool.name,
        arguments: JSON.stringify(args),
      } }],
    });
    finishReason = "tool_calls";
  } else if (tools?.length && JSON.stringify(last.content).includes("Call get_smoke_marker exactly once")) {
    chunks.push(
      { reasoning_content: reasoning },
      { tool_calls: [{ index: 0, id: "call_marker", type: "function", function: { name: "get_smoke_marker", arguments: "{" } }] },
      { tool_calls: [{ index: 0, function: { arguments: "}" } }] },
    );
    finishReason = "tool_calls";
  } else {
    chunks.push({ content: "OK. Synthetic smoke context summarized." });
  }

  response.writeHead(200, { "content-type": "text/event-stream" });
  const head = { id: "chatcmpl-p0", object: "chat.completion.chunk", created: 1, model };
  const send = (body) => response.write(`data: ${JSON.stringify({ ...head, ...body })}\n\n`);
  for (const delta of [{ role: "assistant" }, ...chunks, {}]) {
    send({ choices: [{ index: 0, delta, finish_reason: Object.keys(delta).length ? null : finishReason }] });
  }
  const inputTokens = Math.ceil(JSON.stringify(messages).length / 4);
  send({ choices: [], usage: { prompt_tokens: inputTokens, completion_tokens: 15, total_tokens: inputTokens + 15,
    prompt_tokens_details: { cached_tokens: 8 } } });
  response.end("data: [DONE]\n\n");
}

async function startMockModel(t, onRequest = () => {}) {
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const input = JSON.parse(Buffer.concat(body));
      onRequest(input);
      simulateModel(input, response);
    } catch (error) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test("the workbench image policy blocks forwarding past images to a text model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-image-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = [];
  const baseUrl = await startMockModel(t, (request) => requests.push(request));
  const profile = (model, allowImages) => ({ ...modelProfile(model, {}), baseUrl, apiKey: "fixture", allowImages });
  const read = await createWorker({ profile: profile("deepseek", true), runDir: join(root, "vision"), smokeContext: false });
  const first = await read.openSession();
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#006600" } }).png().toBuffer();
  await first.session.prompt("Read the image", { images: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] });
  const sessionPath = first.manager.getSessionFile();
  first.session.dispose();

  const text = await createWorker({ profile: profile("glm", false), runDir: join(root, "text"), smokeContext: false });
  assert.deepEqual(text.model.input, ["text"]);
  const next = await text.openSession(sessionPath);
  await next.session.prompt("Continue in text");
  next.session.dispose();
  assert.match(JSON.stringify(requests[0].messages), /data:image\/png;base64,/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /image_url|data:image/);
});

test("chat thinking selections reach each model, including after reopening the session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-thinking-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = [];
  const baseUrl = await startMockModel(t, (request) => requests.push(request));
  const cases = [
    ["deepseek", "max", { thinking: { type: "enabled" }, reasoning_effort: "max" }],
    ["deepseek", "off", { thinking: { type: "disabled" }, reasoning_effort: undefined }],
    ["glm", "high", { thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "high" }],
    ["qwen", "on", { chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } }],
    ["qwen", "off", { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } }],
  ];
  const files = new Map();
  for (const [model, level, expected] of cases) {
    const usage = collectTurnUsage();
    const profile = { ...modelProfile(model, {}, level), apiKey: "mock-key", baseUrl };
    const worker = await createWorker({ profile, runDir: join(root, model), observeUsage: usage.observe, smokeContext: false });
    const { session, manager } = await worker.openSession(files.get(model));
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") usage.add(event.message.usage);
    });
    try {
      await session.prompt("Say OK.");
      await session.waitForIdle();
      const request = requests.at(-1);
      for (const [name, value] of Object.entries(expected)) assert.deepEqual(request[name], value, `${model}: ${level}`);
      const stats = usage.finish(200);
      assert.equal(stats.cacheRead, 8);
      assert.equal(stats.output, 15);
      assert.equal(stats.totalTokens, stats.input + stats.output);
      files.set(model, manager.getSessionFile());
    } finally {
      unsubscribe();
      session.dispose();
    }
  }
});

test("turn usage adds tool continuations and distinguishes zero cache hits from missing metrics", () => {
  const usage = collectTurnUsage();
  usage.observe({ prompt_cache_hit_tokens: 0 });
  usage.add({ input: 100, output: 20, cacheRead: 0, cacheWrite: 10, totalTokens: 130 });
  assert.equal(usage.finish(50).cacheRead, 0);
  usage.observe({ prompt_tokens_details: { cached_tokens: 150 } });
  usage.add({ input: 20, output: 25, cacheRead: 150, cacheWrite: 0, totalTokens: 195, reasoning: 10 });
  assert.deepEqual(usage.finish(800), {
    input: 280, output: 45, totalTokens: 325, cacheRead: 150, reasoning: 10, partial: false, durationMs: 800,
  });
  usage.add({ input: 100, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 125 });
  assert.equal(usage.finish(900).cacheRead, null);
  usage.add({ totalTokens: 0 });
  assert.equal(usage.finish(950).partial, true);
  assert.deepEqual(collectTurnUsage().finish(500), { durationMs: 500 });
});

for (const name of ["deepseek", "glm"]) {
  test(`${name} streams a tool call, compacts, and reopens the same session`, { timeout: 30000 }, async (t) => {
    const runDir = await mkdtemp(join(tmpdir(), "pi-worker-test-"));
    t.after(() => rm(runDir, { recursive: true, force: true }));
    const profile = {
      ...modelProfile(name, {}),
      apiKey: "mock-key",
      baseUrl: await startMockModel(t),
    };
    const result = await runModelSmoke({ profile, runDir, timeoutMs: 8000 });
    assert.equal(result.completedTools, 2);
    assert(result.automaticCompactions >= 1);
    assert.equal(result.sessionReopened, true);
    if (name === "deepseek") assert.equal(result.reasoningReplay, true);
  });
}

test("the Worker sends separate DeepSeek Search and Fetch requests", { timeout: 30000 }, async (t) => {
  const runDir = await mkdtemp(join(tmpdir(), "pi-web-test-"));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const env = ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "PI_CODING_AGENT_DIR"];
  const previousEnv = new Map(env.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.DEEPSEEK_API_KEY = "mock-web-key";
  delete process.env.DEEPSEEK_BASE_URL;

  const baseUrl = await startMockModel(t);
  const originalFetch = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === new URL(baseUrl).origin) return originalFetch(input, init);
    assert.equal(url.origin, "https://api.deepseek.com");
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer mock-web-key");
    const body = JSON.parse(init.body);
    calls.push([url.pathname, body]);
    if (url.pathname === "/v1/tools/search") {
      return Response.json({ results: [{ title: "Search & Fetch", url: sourceUrl, summary: "Web tools overview" }] });
    }
    assert.equal(url.pathname, "/v1/tools/fetch");
    return Response.json({ title: "Search & Fetch", content: markdown });
  });

  const result = await runWebSmoke({ profile: { ...modelProfile("qwen", {}), baseUrl }, runDir, timeoutMs: 8000 });
  assert.deepEqual(calls, [
    ["/v1/tools/search", { query: "DeepSeek Search and Fetch official API documentation", count: 3 }],
    ["/v1/tools/fetch", { url: sourceUrl }],
  ]);
  assert.deepEqual(result.source, { title: "Search & Fetch", url: sourceUrl });
  assert.equal(result.markdownChars, markdown.length);

  const extension = await loadDeepSeekWebExtension(runDir);
  const tools = new Map();
  extension({ on() {}, registerTool: (tool) => tools.set(tool.name, tool) });
  const fetchContent = tools.get("fetch_content");
  for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/"]) {
    await assert.rejects(fetchContent.execute("private-url", { url }), /requires a public web address/);
  }
  assert.equal(calls.length, 2);
});
