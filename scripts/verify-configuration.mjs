import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

export async function testConfiguration({ http, json, chat, chatRun, eventually, a, b, ownerA, ownerB }) {
  const operator = { account: "ops" };
  const root = "/api/admin/configuration";
  const query = `?workspace=${a.workspaceId}`;
  const note = "A2 configuration regression";
  const config = (suffix = "") => json(root + suffix, operator);
  const input = (state, change) => ({ expectedVersion: state.version, expectedPlatformVersion: state.effective.platformVersion, reason: note, ...change });
  const write = (suffix, state, change, expect = 200) => json(root + suffix, { ...operator, expect, data: input(state, change) });
  const loadCredential = (workspace) => json(`/api/admin/workspaces/${workspace}/credentials`, operator);
  const credentialPath = (workspace) => `/api/admin/workspaces/${workspace}/credentials/qwen`;
  const rotate = (workspace, revision, credential) => json(credentialPath(workspace), {
    ...operator, data: { expectedVersion: revision, action: "rotate", credential, reason: note },
  });
  const snapshot = (workspace, run) => json(`/api/admin/workspaces/${workspace}/runs/${run}/configuration`, operator).then((data) => data.snapshot);
  const finish = (run, owner) => eventually(() => chatRun(run, owner), ({ status }) => ["completed", "cancelled", "failed"].includes(status));
  const local = new pg.Client();
  await local.connect();

  try {
    await http(root, { ...ownerA, expect: 401 });
    const platform = await config();
    const platformDraft = { ...platform.document, defaultModel: "glm", tools: { ...platform.document.tools, write: 1 } };
    const preview = await write("/preview", platform, { document: platformDraft });
    assert.deepEqual(preview.diff.map(({ field }) => field), ["defaultModel", "tools"]);
    const concurrent = await Promise.all(Array.from({ length: 2 }, () => write("", platform, { document: platformDraft }, [200, 409])));
    assert.equal(concurrent.filter(({ error }) => error === "staleConfiguration").length, 1);
    const published = await config();
    assert.notEqual(published.version, platform.version);
    assert.equal(published.document.defaultModel, "glm");
    assert.equal((await json("/api/capabilities", ownerB)).modelOptions.defaultModel, "glm");
    assert.match(await (await http("/admin/configuration", operator)).text(), /预览差异/);

    const workspace = await config(query);
    const mcpPage = await (await http(`/admin/configuration${query}&tab=mcp`, operator)).text();
    assert.match(mcpPage, /id="config-tab-mcp"[^>]*aria-selected="true"/);
    assert.match(mcpPage, /Context7 MCP 凭据，已启用/);
    assert.deepEqual(await write(query, workspace, { document: { tools: { write: 0 } } }, 400), { error: "invalidConfiguration" });
    const skill = workspace.skills.find(({ id }) => id === a.skill);
    const draft = { models: ["qwen"], defaultModel: "qwen", capabilities: { context7: false },
      tools: { edit: 1 }, skillPins: { [skill.name]: skill.id } };
    const saved = await write(query, workspace, { document: draft });
    const localConfig = await config(query);
    assert.equal(localConfig.version, saved.version);
    assert.equal(localConfig.effective.tools.write, 1);
    assert.equal(localConfig.effective.tools.edit, 1);
    assert.equal(localConfig.effective.capabilities.context7, false);
    assert.deepEqual((await json("/api/capabilities", ownerA)).modelOptions.models, [{ id: "qwen", configured: true, imageInput: false }]);
    assert.equal((await json("/api/capabilities/context7", ownerA)).enabled, false);
    await http("/api/capabilities/context7", { ...ownerA, method: "PATCH", data: { enabled: true, credential: "workbench-attempt" }, expect: 403 });

    const beforeA = (await loadCredential(a.workspaceId)).qwen.revision;
    const beforeB = (await loadCredential(b.workspaceId)).qwen.revision;
    const connector = (kind, data, expect = 200) => json(`/api/admin/workspaces/${a.workspaceId}/credentials/${kind}`,
      { ...operator, expect, data: { reason: note, ...data } });
    const originalMcp = (await loadCredential(a.workspaceId)).context7.revision;
    const changedMcp = await connector("context7", { expectedVersion: originalMcp, action: "rotate", credential: "synthetic-context7-a-rotated" });
    assert.equal(changedMcp.configured, true);
    assert.notEqual(changedMcp.revision, originalMcp);
    await connector("context7", { expectedVersion: changedMcp.revision, action: "rotate", credential: "synthetic-context7-a" });
    const webhook = "https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000";
    const secret = "synthetic-feishu-signing-key";
    assert.deepEqual(await connector("feishu", { expectedVersion: null, action: "bind", credential: "https://example.test/hook" }, 400),
      { error: "invalidCredential" });
    const bound = await connector("feishu", { expectedVersion: null, action: "bind", credential: webhook, secret });
    assert.equal(bound.enabled, true);
    assert.equal((await loadCredential(b.workspaceId)).feishu, undefined);
    const disabled = await connector("feishu", { expectedVersion: bound.revision, action: "disable" });
    const revoked = await connector("feishu", { expectedVersion: disabled.revision, action: "revoke" });
    assert.equal(revoked.configured, false);
    assert.ok(!JSON.stringify(await loadCredential(a.workspaceId)).includes(secret));
    const rotated = await rotate(a.workspaceId, beforeA, "synthetic-model-a-a2");
    assert.notEqual(rotated.revision, beforeA);
    assert.equal((await loadCredential(b.workspaceId)).qwen.revision, beforeB);
    await http(credentialPath(a.workspaceId) + "/test", { ...operator, data: {} });
    await http(credentialPath(a.workspaceId), { ...operator, expect: 409,
      data: { expectedVersion: beforeA, action: "revoke", reason: note } });

    const runA = { id: randomUUID(), runId: randomUUID() };
    await json("/api/chat", { ...ownerA, expect: 202,
      data: { ...runA, prompt: "P5 A2 binding rotated", skillVersionId: skill.id } });
    const runB = await chat(ownerB.account, "P5 A2 binding b");
    assert.equal((await finish(runA, ownerA)).answer, "A2 binding verified");
    assert.equal((await finish(runB, ownerB)).answer, "A2 binding verified");
    const [snapA, snapB] = await Promise.all([snapshot(a.workspaceId, runA.runId), snapshot(b.workspaceId, runB.runId)]);
    assert.equal(snapA.model, "qwen");
    assert.equal(snapA.platformVersion, published.version);
    assert.equal(snapA.workspaceVersion, saved.version);
    assert.equal(snapA.skillVersion, skill.id);
    assert.equal(snapA.modelCredential, rotated.revision);
    assert.equal(snapB.modelCredential, beforeB);
    assert.equal(await snapshot(b.workspaceId, runA.runId), null);
    assert.ok(!(await (await http(`/api/admin/audit?workspace=${a.workspaceId}`, operator)).text()).includes("synthetic-model-a-a2"));
    assert.ok(!JSON.stringify(await json(`/api/admin/audit?workspace=${a.workspaceId}`, operator)).includes(secret));

    const rollback = await write("", published, { restoreVersion: platform.version });
    assert.notEqual(rollback.version, platform.version);
    assert.deepEqual((await config()).document, platform.document);
    const inherited = localConfig.history.find(({ document }) => !Object.keys(document).length);
    await write(query, await config(query), { restoreVersion: inherited.id });
    assert.deepEqual((await config(query)).document, {});
    const restored = await rotate(a.workspaceId, rotated.revision, "synthetic-model-a");
    const runRestored = await chat(ownerA.account, "P5 A2 binding a");
    assert.equal((await finish(runRestored, ownerA)).answer, "A2 binding verified");
    const trace = await snapshot(a.workspaceId, runRestored.runId);
    assert.equal(trace.modelCredential, restored.revision);
    assert.equal(trace.platformVersion, rollback.version);

    // Hold the same session lock as the Worker so the approved call cannot start during the policy change.
    const tool = process.env.P5_CHAT_SANDBOX === "1" ? "save_workspace_file" : "write_workspace_file";
    const name = "a2-revoked-approval.txt";
    const steps = tool === "save_workspace_file" ? [
      { name: "write", args: { name, content: "must remain staged" } },
      { name: tool, args: { path: name, name } },
    ] : [{ name: tool, args: { name, content: "must remain staged" } }];
    const blocked = await chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify({ account: "a", steps }));
    const pending = await eventually(() => chatRun(blocked, ownerA), (run) =>
      Boolean(run.approval) || ["failed", "cancelled", "completed"].includes(run.status));
    assert.ok(pending.approval, JSON.stringify({ status: pending.status, error: pending.error, answer: pending.answer }));
    await local.query("SELECT pg_advisory_lock(hashtextextended($1,1571))", [blocked.id]);
    try {
      await json(`/api/workbench/runs/${blocked.runId}/approval`, { ...ownerA, data: { id: pending.approval.id, decision: "approve" } });
      const restoredPlatform = await config();
      await write("", restoredPlatform, { document: { ...restoredPlatform.document, tools: { ...restoredPlatform.document.tools, [tool]: 2 } } });
      await write("", await config(), { restoreVersion: restoredPlatform.version });
    } finally {
      await local.query("SELECT pg_advisory_unlock(hashtextextended($1,1571))", [blocked.id]);
    }
    assert.equal((await finish(blocked, ownerA)).error, "toolDisabled");
    await http(`/api/workbench/files?name=${name}`, { ...ownerA, expect: 404 });
  } finally { await local.end(); }
  console.log("A2 previews, concurrent publishing, scoped key rotation, rollback, run versions and revocation of approved tools passed");
}
