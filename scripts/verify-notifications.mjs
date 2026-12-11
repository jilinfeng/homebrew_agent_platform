import { evaluate, recordCase } from "./evaluation-report.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { testExecution } from "./verify-workbench-execution.mjs";
import { verifyNotificationMobile } from "./verify-notification-mobile.mjs";

const endpoint = "/api/notifications";
const terminal = (row) => row && ["completed", "cancelled", "failed"].includes(row.status);

export async function testNotifications({ http, json, chat, chatRun, eventually, a, ownerA, ownerB, restartWorker, onEvaluationRun }) {
  const admin = { account: "ops" };
  const recipient = randomUUID();
  const credentials = `/api/admin/workspaces/${a.workspaceId}/credentials`;
  const provider = new URL(`/test/feishu/${recipient}/control`, process.env.QWEN_BASE_URL);
  const database = new pg.Client();
  await database.connect();

  const history = async (owner = ownerA) => (await json(endpoint, owner)).notifications;
  const delivery = (run, type, status = "sent") => eventually(
    async () => (await history()).find(({ run_id, event_type }) => run_id === run && event_type === type),
    (row) => row?.status === status,
  );
  const finish = (run) => eventually(() => chatRun(run, ownerA), terminal);
  const records = async () => (await fetch(provider)).json();
  async function behaviors(...modes) {
    assert.equal((await fetch(provider, { method: "POST", body: JSON.stringify({ modes }) })).status, 204);
  }
  async function verifyLink(entry, kind, run, chatId, approvalId = null) {
    const target = `${endpoint}/${entry.id}`;
    const sent = (await records()).filter(({ text }) => text.includes(`/?notice=${entry.id}`));
    assert.ok(sent.length && sent.every(({ signed }) => signed));
    assert.ok(sent.every(({ text }) => !/synthetic|private|workspaceFile/.test(text)));
    assert.equal(new URL(sent.at(-1).text.split("\n").at(-1)).origin, new URL(process.env.P5_TEST_URL).origin);
    await http(target, { expect: 401 });
    await http(target, { ...ownerB, expect: 404 });
    const result = await json(target, ownerA);
    assert.deepEqual([result.kind, result.runId, result.chatId, result.approvalId], [kind, run, chatId, approvalId]);
    const auditUrl = `/api/admin/workspaces/${a.workspaceId}/runs/${run}/notifications?kind=${kind}`;
    await http(auditUrl, { ...ownerA, expect: 401 });
    const adminHistory = (await json(auditUrl, admin)).notifications;
    assert.equal(adminHistory.find(({ id }) => id === entry.id)?.destination_revision, binding.revision);
    assert.doesNotMatch(JSON.stringify(adminHistory), /open\.feishu\.cn|synthetic-w4-signing/);
    return sent;
  }

  for (const task of (await json("/api/automations", ownerA)).tasks) {
    if (task.status === "active" && task.kind === "cron") await json(`/api/automations/tasks/${task.id}/pause`, { ...ownerA, data: {} });
  }
  const original = (await json(credentials, admin)).feishu;
  const binding = await json(`${credentials}/feishu`, { ...admin, data: {
    action: "bind", expectedVersion: original?.revision ?? null, credential: `https://open.feishu.cn/open-apis/bot/v2/hook/${recipient}`,
    secret: "synthetic-w4-signing-secret", reason: "W4 local release fixture",
  } });

  try {
    assert.deepEqual((await json(endpoint, ownerA)).preferences,
      { approvals: true, failures: true, completions: false, connected: true });
    assert.deepEqual(await history(ownerB), []);
    assert.ok((await json(`${credentials}/feishu/test`, { ...admin, data: {} })).ok);
    assert.ok((await records()).some(({ text, signed }) => signed && text.includes("连接测试")));
    assert.ok((await json(`/api/admin/audit?workspace=${a.workspaceId}`, admin)).items.some(({ action, result, changeSummary }) =>
      action === "credential_test" && result === "succeeded" && changeSummary.provider === "feishu"));
    await http(endpoint, { ...ownerA, data: { completions: true }, expect: 400 });
    await http(endpoint, { ...ownerA, data: {}, headers: { origin: "https://invalid.example" }, expect: 403 });
    const secret = "synthetic-private-workspace-content";
    const name = "w4-review.txt";
    const real = process.env.P5_CHAT_SANDBOX === "1";
    const steps = real ? [{ name: "write", args: { name, content: secret }, expect: name },
      { name: "save_workspace_file", args: { path: name, name }, expect: name }] : [
      { name: "write_workspace_file", args: { name, content: secret } },
    ];
    await behaviors("httpLimited", "limited", "ok");
    const gated = await chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify({ account: "a", steps }));
    onEvaluationRun?.(gated.runId);
    const waiting = await eventually(() => chatRun(gated, ownerA), (row) => row.approval || terminal(row));
    assert.ok(waiting.approval, JSON.stringify(waiting));
    const approval = waiting.approval.id;
    const pending = await delivery(gated.runId, "approval");
    assert.equal(pending.attempts, 3);
    assert.deepEqual(pending.deliveries.map(({ status, code }) => [status, code]),
      [["retrying", "rateLimited"], ["retrying", "rateLimited"], ["sent", "accepted"]]);
    const sentApproval = await verifyLink(pending, "chat", gated.runId, gated.id, approval);
    assert.equal(sentApproval.length, 3);

    // Replay the same event and restart with the approval still pending. Only the original notification survives.
    await database.query(`
      INSERT INTO p1_events(run_id, seq, workspace_id, payload)
      SELECT run_id, seq+1000, workspace_id,payload FROM p1_events
      WHERE run_id=$1 AND payload #>> '{approval,id}'=$2 LIMIT 1`, [gated.runId, approval]);
    await restartWorker();
    if (process.env.P5_TEST_CHROME) {
      await verifyNotificationMobile({ link: sentApproval.at(-1).text.split("\n").at(-1), approval, denied: true });
    }
    const approvalUrl = `/api/workbench/runs/${gated.runId}/approval`;
    const approve = { id: approval, decision: "approve" };
    await http(approvalUrl, { ...ownerB, data: approve, expect: 409 });
    await http(approvalUrl, { ...ownerA, data: approve });
    await http(approvalUrl, { ...ownerA, data: approve, expect: [200, 409] });
    assert.equal((await finish(gated)).status, "completed");
    assert.equal(await (await http(`/api/workbench/files?name=${name}`, ownerA)).text(), secret);
    assert.deepEqual((await history()).filter(({ run_id }) => run_id === gated.runId).map(({ id }) => id), [pending.id]);
    assert.equal((await verifyLink(pending, "chat", gated.runId, gated.id, approval)).length, 3);

    // Enqueue joins the state transaction and rolls back with it.
    const rolledBack = randomUUID();
    await database.query("BEGIN");
    try {
      await database.query(`
        INSERT INTO p2_runs(id,workspace_id,title,topic,model,source,status) VALUES ($1,$2,'W4 rollback','','qwen','manual','failed')`,
      [rolledBack, a.workspaceId]);
      assert.equal((await database.query("SELECT FROM p5_notifications WHERE run_id=$1", [rolledBack])).rowCount, 1);
    } finally {
      await database.query("ROLLBACK");
    }
    assert.ok(!(await history()).some(({ run_id }) => run_id === rolledBack));

    const failed = await chat(ownerA.account, "W4 synthetic chat failure");
    assert.equal((await finish(failed)).status, "failed");
    await verifyLink(await delivery(failed.runId, "failed"), "chat", failed.runId, failed.id);
    await behaviors("timeout");
    await json(endpoint, { ...ownerA, data: { approvals: true, failures: true, completions: true } });
    const timed = await chat(ownerA.account, "publish test file");
    assert.equal((await finish(timed)).status, "completed");
    const unknown = await delivery(timed.runId, "completed", "unknown");
    assert.equal(unknown.result_code, "providerTimeout");
    assert.equal(unknown.attempts, 1);
    assert.equal((await verifyLink(unknown, "chat", timed.runId, timed.id)).length, 1);

    const runScript = async (input) => {
      const task = randomUUID();
      const run = randomUUID();
      await json("/api/automations/tasks", { ...ownerA, expect: 201, data: {
        id: task, kind: "manual", model: "qwen", title: "W4 script", scriptId: "text-summary", scriptInput: input,
      } });
      await json(`/api/automations/tasks/${task}/run`, { ...ownerA, expect: 202, data: { id: run } });
      return run;
    };
    const nativeFailure = await runScript("missing-w4-input.txt");
    const nativeNotice = await delivery(nativeFailure, "failed");
    await verifyLink(nativeNotice, "automation", nativeFailure, null);
    await http(`/api/automations/runs/${nativeFailure}`, { ...ownerB, expect: 404 });
    assert.equal((await json(`/api/automations/runs/${nativeFailure}`, ownerA)).runs[0].error, "scriptInputUnavailable");

    await behaviors("interrupted");
    const nativeSuccess = await runScript("same-name.txt");
    const inflight = await delivery(nativeSuccess, "completed", "sending");
    await eventually(records, (requests) => requests.some(({ text }) => text.includes(`/?notice=${inflight.id}`)));
    await restartWorker();
    await database.query("UPDATE p5_notifications SET lease_until=now()-interval '1 second' WHERE id=$1", [inflight.id]);
    const interrupted = await delivery(nativeSuccess, "completed", "unknown");
    assert.equal(interrupted.result_code, "workerInterrupted");
    assert.equal(interrupted.deliveries[0].status, "unknown");
    const sentNative = await verifyLink(interrupted, "automation", nativeSuccess, null);
    assert.equal(sentNative.length, 1);
    const native = (await json(`/api/automations/runs/${nativeSuccess}`, ownerA)).runs[0];
    assert.ok(native.artifacts.length);
    await http(`/api/workbench/artifacts/${native.artifacts[0].id}/download`, ownerA);
    await http(`/api/workbench/artifacts/${native.artifacts[0].id}/download`, { ...ownerB, expect: 404 });
    if (process.env.P5_TEST_CHROME) {
      await verifyNotificationMobile({ link: sentNative[0].text.split("\n").at(-1) });
    }

    if (real) {
      await evaluate("projectCsv", (onEvaluationRun) => testExecution({
        http, json, chat, chatRun, eventually, ownerA, ownerB, onEvaluationRun,
        onTaskApproval: async (task, run) => {
          const entry = await delivery(task.id, "approval");
          await verifyLink(entry, "automation", task.id, task.execution_session, run.approval.id);
          assert.equal((await json(`${endpoint}/${entry.id}`, ownerA)).executionId, run.id);
          await restartWorker();
        },
        onTaskDelivered: async (task, run) => {
          await verifyLink(await delivery(task.id, "completed"), "automation", task.id, task.execution_session);
          assert.deepEqual((await history()).filter(({ run_id }) => run_id === task.id).map(({ event_type }) => event_type),
            ["completed", "approval"]);
          assert.ok(!(await history()).some(({ run_id }) => run_id === run.id));
        },
        onTaskFailed: async (task) => {
          await verifyLink(await delivery(task.id, "failed"), "automation", task.id, task.execution_session);
          assert.deepEqual((await history()).filter(({ run_id }) => run_id === task.id).map(({ event_type }) => event_type),
            ["failed"]);
        },
      }));
    } else recordCase("projectCsv", "skipped");
    assert.deepEqual(await history(ownerB), []);
    console.log("W4 transactional enqueue, approval restart, Feishu retry, uncertain deliveries, scoped return links and artifact access passed");
  } finally {
    await json(`${credentials}/feishu`, { ...admin,
      data: { action: "revoke", expectedVersion: binding.revision, reason: "W4 fixture cleanup" } });
    await database.end();
  }
}
