import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

export async function testAdmin({ http, json, chat, sessions, a, b }) {
  const root = "/api/admin";
  const operator = { account: "ops" };
  const password = process.env.P5_TEST_ACCOUNT_PASSWORD;
  const signIn = (path, email, expect, headers) => http(path, { expect, headers, data: { email, password } });
  const login = await signIn(`${root}/auth/sign-in/email`, "ops@example.test", 200);
  const cookie = login.headers.getSetCookie().find((value) => value.startsWith("workbench-admin.session_token="));
  assert.ok(cookie, "Expected an independent administrator session cookie");
  sessions.set(operator.account, cookie.split(";")[0]);

  await signIn(`${root}/auth/sign-in/email`, "owner-a@example.test", 401);
  await signIn("/api/auth/sign-in/email", "ops@example.test", 401, { "x-forwarded-for": "192.0.2.24" });
  await http(`${root}/auth/sign-up/email`, { expect: 404, data: { email: "new@example.test", password, name: "new" } });
  await http("/api/workspace", { ...operator, expect: 401 });
  await http(`/api/workbench/chats/${a.chat}`, { ...operator, expect: 401 });
  await http(`/api/workbench/artifacts/${a.artifact}/download`, { ...operator, expect: 401 });
  await http(`${root}/workspaces`, { expect: 401 });
  await http(`${root}/audit`, { account: "owner-a", expect: 401 });
  assert.match(await (await http("/admin", { account: "owner-a" })).text(), /使用独立的管理员账号登录/);
  assert.match(await (await http("/admin", operator)).text(), /工作区诊断/);
  assert.deepEqual((await json(`${root}/workspaces?q=owner-a`, operator)).items,
    [{ id: a.workspaceId, email: "owner-a@example.test" }]);
  assert.deepEqual((await json(`${root}/workspaces?q=${b.workspaceId}`, operator)).items,
    [{ id: b.workspaceId, email: "owner-b@example.test" }]);

  const sensitive = "PRIVATE_FIXTURE_TOOL_CONTENT";
  const first = await chat("owner-a", sensitive);
  const second = await chat("owner-a", sensitive);
  let backing;
  const automationId = randomUUID();
  const approvalId = randomUUID();
  const callId = "tool-call-fixture";
  const database = new pg.Client();
  await database.connect();
  const runPath = (workspace, id) => `${root}/workspaces/${workspace}/runs/${id}/cancel`;
  const cancel = (workspace, id, reason, expect = 200) =>
    json(runPath(workspace, id), { ...operator, data: { reason }, expect });
  const audit = (query) => json(`${root}/audit?${query}`, operator);
  const eventPath = `/api/workbench/runs/${first.runId}/events`;
  try {
    await database.query(`UPDATE p1_runs SET status='running', seq=1, approval=$2, answer=$3, thinking=$3 WHERE id=$1`,
      [second.runId, { id: approvalId, callId, args: { command: sensitive }, before: sensitive }, sensitive]);
    backing = await chat("owner-a", sensitive);
    await database.query("INSERT INTO p1_events VALUES ($1, 1, $2, $3)", [second.runId,
      { approval: { id: approvalId, callId, content: sensitive }, toolOutput: sensitive }, a.workspaceId]);
    await database.query(`INSERT INTO p2_runs(id, workspace_id, execution_id, title, topic, model, source, status)
      VALUES ($1, $2, $3, $4, $4, 'qwen', 'manual', 'running')`, [automationId, a.workspaceId, backing.runId, sensitive]);

    const diagnosticsPath = `${root}/workspaces/${a.workspaceId}/runs`;
    const diagnostics = await json(diagnosticsPath, operator);
    assert.equal(JSON.stringify(diagnostics).includes(sensitive), false);
    const pending = diagnostics.items.find(({ id }) => id === second.runId);
    assert.deepEqual([pending.diagnostic, pending.canCancel, pending.approvalId, pending.toolCallId],
      ["waitingApproval", false, approvalId, callId]);
    assert.ok(diagnostics.items.some(({ id, kind, status }) => id === a.report && kind === "automation" && status === "completed"));
    assert.ok(diagnostics.items.some(({ id, kind, canCancel }) => id === automationId && kind === "automation" && !canCancel));
    assert.ok(!diagnostics.items.some(({ id }) => id === backing.runId));
    const detail = await (await http(`/admin?workspace=${a.workspaceId}&run=${second.runId}`, operator)).text();
    assert.match(detail, /等待人工确认/);
    assert.ok(detail.includes(approvalId));
    assert.ok(!detail.includes(sensitive));
    assert.deepEqual((await json(`${diagnosticsPath}?run=${b.run}`, operator)).items, []);

    const note = "队列中的任务已重复提交";
    await http(runPath(a.workspaceId, first.runId), { account: "owner-a", expect: 401, data: { reason: note } });
    await http(runPath(a.workspaceId, first.runId), { ...operator, expect: 403, method: "POST", headers: { origin: "https://invalid.example" } });
    assert.deepEqual(await cancel(a.workspaceId, first.runId, "  ", 400), { error: "invalidReason" });
    assert.deepEqual(await cancel(b.workspaceId, first.runId, note, 404), { error: "notFound" });
    assert.deepEqual(await cancel(a.workspaceId, a.report, note, 404), { error: "notFound" });
    assert.deepEqual(await cancel(a.workspaceId, backing.runId, note, 404), { error: "notFound" });
    assert.deepEqual(await cancel(a.workspaceId, second.runId, note, 409), { error: "runNotQueued" });

    // A Worker can hold the session lock while the row is still queued.
    await database.query("SELECT pg_advisory_lock(hashtextextended($1, 1571))", [first.id]);
    assert.deepEqual(await cancel(a.workspaceId, first.runId, note, 409), { error: "runNotQueued" });
    await database.query("SELECT pg_advisory_unlock(hashtextextended($1, 1571))", [first.id]);

    await database.query("ALTER TABLE workbench_admin.audit ADD CONSTRAINT fixture_failure CHECK (reason <> 'audit fixture failure') NOT VALID");
    try {
      await cancel(a.workspaceId, first.runId, "audit fixture failure", 503);
      const { rows } = await database.query("SELECT status, seq FROM p1_runs WHERE id = $1", [first.runId]);
      assert.deepEqual(rows, [{ status: "queued", seq: 0 }]);
      assert.deepEqual((await audit(`run=${first.runId}`)).items, []);
    } finally {
      await database.query("ALTER TABLE workbench_admin.audit DROP CONSTRAINT fixture_failure");
    }

    const results = await Promise.all(Array.from({ length: 2 }, () => cancel(a.workspaceId, first.runId, note)));
    assert.ok(results.every(({ status }) => status === "cancelled"));
    assert.deepEqual(results.map(({ alreadyCancelled }) => alreadyCancelled).sort(), [false, true]);
    const history = await json(`/api/workbench/chats/${first.id}`, { account: "owner-a" });
    assert.equal(history.runs[0].status, "cancelled");
    const events = await (await http(eventPath, { account: "owner-a" })).text();
    assert.equal(events.match(/"status":"cancelled"/g)?.length, 1);
    const { items } = await audit(`run=${first.runId}`);
    assert.equal(items.length, 1);
    assert.deepEqual([items[0].operatorEmail, items[0].workspaceId, items[0].runId, items[0].action, items[0].reason, items[0].result],
      ["ops@example.test", a.workspaceId, first.runId, "cancelQueuedChat", note, "succeeded"]);
    assert.deepEqual(items[0].changeSummary, { before: { status: "queued" }, after: { status: "cancelled" } });
    assert.deepEqual((await audit(`workspace=${a.workspaceId}`)).items, items);
    assert.deepEqual((await audit(`workspace=${b.workspaceId}&run=${first.runId}`)).items, []);
    assert.ok((await (await http(`/admin/audit?run=${first.runId}`, operator)).text()).includes(note));
  } finally {
    await database.query("DELETE FROM p2_runs WHERE id = $1", [automationId]);
    await database.query("DELETE FROM p1_sessions WHERE id = ANY($1)", [[first.id, second.id, backing?.id]]);
    await database.end();
  }

  await http(`${root}/auth/sign-out`, { ...operator, data: {} });
  await http(`${root}/workspaces`, { ...operator, expect: 401 });
  assert.deepEqual(await json("/api/workspace", { account: "owner-a" }), { id: a.workspaceId });
  console.log("A1 administrator isolation, redacted diagnostics, cancellation races, rollback and audit passed");
}
