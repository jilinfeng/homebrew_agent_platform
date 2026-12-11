import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { workspaceModel } from "../src/agent-runtime/model-credentials.js";
import { configureContext7, checkContext7 } from "../src/capabilities/mcp.js";
import { encryptCredential } from "../src/capabilities/credentials.js";
import { database } from "../src/database/client.js";
import { feishuCredential, sendFeishu } from "../src/notifications/feishu.js";

test("two workspaces use only their bound model and MCP credentials", async (t) => {
  const environment = { P3_CREDENTIAL_SECRET: "isolated-model-and-mcp-test-secret", DEEPSEEK_API_KEY: "shared-key-must-not-be-used" };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const [a, b] = [randomUUID(), randomUUID()];
  const modelKeys = new Map([a, b].map((workspace, i) =>
    [workspace, encryptCredential(`model:${workspace}:deepseek`, `model-fixture-${i}`)]));
  const mcpKeys = new Map();
  t.mock.method(database(), "query", async (sql, [workspace, , ciphertext]) => {
    if (sql.includes("INSERT INTO p3_context7")) mcpKeys.set(workspace, ciphertext);
    if (sql.includes("SELECT enabled, credential")) return { rows: [{ enabled: true, credential: mcpKeys.get(workspace) }] };
    return { rows: modelKeys.has(workspace) ? [{ model: "deepseek", ciphertext: modelKeys.get(workspace) }] : [] };
  });
  const credentials = await Promise.all([a, b].map((workspace_id) => workspaceModel({ workspace_id, model: "deepseek" })));
  assert.deepEqual(credentials.map(({ profile, searchKey }) => [profile.apiKey, searchKey]),
    [["model-fixture-0", "model-fixture-0"], ["model-fixture-1", "model-fixture-1"]]);
  await assert.rejects(workspaceModel({ workspace_id: randomUUID(), model: "deepseek" }), /modelCredentialUnavailable/);
  modelKeys.set(a, modelKeys.get(b));
  await assert.rejects(workspaceModel({ workspace_id: a, model: "deepseek" }));

  await configureContext7(a, { enabled: true, credential: "mcp-fixture-a" });
  await configureContext7(b, { enabled: true, credential: "mcp-fixture-b" });
  const tokens = new Set();
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const request = JSON.parse(options.body);
    tokens.add(new Headers(options.headers).get("authorization"));
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = request.method === "initialize"
      ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : { tools: ["resolve-library-id", "query-docs"].map((name) => ({ name, inputSchema: { type: "object" } })) };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  await Promise.all([checkContext7(a), checkContext7(b)]);
  assert.deepEqual([...tokens].sort(), ["Bearer mcp-fixture-a", "Bearer mcp-fixture-b"]);
  mcpKeys.set(a, mcpKeys.get(b));
  await assert.rejects(checkContext7(a), /connectionFailed/);
});

test("the Feishu connection test uses only the fixed webhook endpoint and sends a signed text request", async (t) => {
  const endpoint = "https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000";
  assert.throws(() => feishuCredential(endpoint.replace("open.feishu.cn", "example.test"), "test-key"), /invalidCredential/);
  const secret = "local-test-signing-key";
  const request = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, endpoint);
    assert.equal(options.redirect, "error");
    const input = JSON.parse(options.body);
    assert.match(input.timestamp, /^\d+$/);
    assert.match(input.sign, /^[A-Za-z0-9+/]{43}=$/);
    assert.deepEqual(input.content, { text: "test connection" });
    assert.equal(input.msg_type, "text");
    assert.ok(!options.body.includes(secret));
    return Response.json({ code: 0 });
  });
  await sendFeishu(feishuCredential(endpoint, secret), "test connection");
  assert.equal(request.mock.callCount(), 1);
});
