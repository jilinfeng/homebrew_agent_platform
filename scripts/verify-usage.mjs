import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const usage = "/api/admin/usage";
const admin = { account: "ops" };
const terminal = ["completed", "failed", "cancelled"];

function workers() {
  return Array.from({ length: 2 }, () => new pg.Client({ user: "workbench_worker", password: process.env.WORKBENCH_WORKER_DB_PASSWORD }));
}

async function scoped(client, workspace, command, args) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('workbench.workspace',$1,true)", [workspace]);
    const { rows: [row] } = await client.query(command, args);
    await client.query("COMMIT");
    return row?.result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function testLedger({ json, report, setBudget, b }) {
  const { id: workspace } = await json("/api/workspace", { account: "fresh" });
  const pool = workers();
  const owner = new pg.Client();
  await Promise.all([owner, ...pool].map((connection) => connection.connect()));
  const targets = Array.from({ length: 2 }, () => ({ chat: randomUUID(), run: randomUUID() }));
  const automation = randomUUID();
  const invoke = (idx, command, args, scope = workspace) => scoped(pool[idx], scope, command, args);
  const reserve = (idx, target, op, scopedWorkspace) => invoke(idx,
    "SELECT workbench_scope.reserve_usage('chat',$1,$2,'model','qwen',NULL,100,60) AS result", [target.run, op], scopedWorkspace);
  try {
    await setBudget(workspace, { monthModelCalls: 1, runTokens: 150 });
    for (const target of targets) {
      await owner.query("SELECT pg_advisory_lock(hashtextextended($1,1571))", [target.chat]);
      await owner.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'usage fixture')", [target.chat, workspace]);
      await owner.query(`INSERT INTO p1_runs(id,session_id,workspace_id,model,locale,prompt,status)
        VALUES($1,$2,$3,'qwen','zh-CN','fixture','running')`, [target.run, target.chat, workspace]);
    }
    await owner.query(`INSERT INTO p2_runs(id,workspace_id,execution_id,title,topic,model,source,status)
      VALUES($1,$2,$3,'usage fixture','','qwen','manual','running')`, [automation, workspace, targets[0].run]);
    const operations = targets.map(() => randomUUID());
    const first = await Promise.all(targets.map((target, i) => reserve(i, target, operations[i])));
    const winner = first.findIndex(({ id }) => id);
    assert.ok(winner >= 0);
    assert.equal(first[winner].maxTokens, 50);
    assert.deepEqual(first[1 - winner], { error: "monthModelCallsExceeded" });
    assert.deepEqual(await reserve(1 - winner, targets[winner], operations[winner]), { error: "usageOperationDuplicate" });
    assert.deepEqual(await reserve(1 - winner, targets[winner], randomUUID(), b.workspaceId), { error: "stopped" });
    const before = await report({ workspace });
    assert.equal(before.summary.reservedCalls, 1);
    assert.equal(before.summary.reservedTokens, 150);
    assert.equal(before.summary.denied, 1);

    await invoke(winner, "SELECT workbench_scope.recover_usage('chat',$1)", [targets[winner].run]);
    assert.equal((await report({ workspace })).summary.reservedTokens, 0);
    const replacement = await reserve(0, targets[0], randomUUID());
    assert.equal(replacement.maxTokens, 50);
    const start = () => invoke(0, "SELECT workbench_scope.start_usage($1,'chat',$2) AS result", [replacement.id, targets[0].run]);
    assert.equal(await start(), true);
    assert.equal(await start(), false);
    await invoke(0, "SELECT workbench_scope.recover_usage('chat',$1)", [targets[0].run]);
    await invoke(1, "SELECT workbench_scope.settle_usage($1,1,NULL,'completed')", [replacement.id]);
    const { items, summary } = await report({ workspace, run: automation, kind: "automation" });
    assert.equal(summary.modelCalls, 1);
    assert.equal(summary.tokens, 150);
    assert.equal(summary.unknown, 1);
    assert.equal(items.find(({ id }) => id === replacement.id).quality, "unknown");
    assert.deepEqual((await report({ workspace, run: targets[0].run, kind: "chat" })).items, []);

    const { rows: [periods] } = await owner.query(`SELECT workbench_usage.cycle('2026-12-31T15:59:59Z')::text AS prior,
      workbench_usage.cycle('2026-12-31T16:00:00Z')::text AS next`);
    assert.deepEqual(periods, { prior: "2026-12-01", next: "2027-01-01" });

    await setBudget(workspace, { monthModelCalls: 2 });
    const boundary = await reserve(1, targets[1], randomUUID());
    await invoke(1, "SELECT workbench_scope.start_usage($1,'chat',$2) AS result", [boundary.id, targets[1].run]);
    // Seed the admitted period just before rollover, then settle the same ticket this month.
    const { rows: [{ month }] } = await owner.query(`UPDATE workbench_usage.ledger
      SET cycle=(workbench_usage.cycle(now())-interval '1 month')::date WHERE id=$1 RETURNING to_char(cycle,'YYYY-MM') AS month`, [boundary.id]);
    await invoke(1, "SELECT workbench_scope.settle_usage($1,17,NULL,'completed')", [boundary.id]);
    assert.equal((await report({ workspace, month, run: targets[1].run })).summary.reportedTokens, 17);
    assert.equal((await report({ workspace })).summary.tokens, 150);
  } finally {
    await owner.query("DELETE FROM p2_runs WHERE id=$1", [automation]);
    await owner.query("DELETE FROM p1_sessions WHERE id=ANY($1)", [targets.map(({ chat }) => chat)]);
    await Promise.all([owner, ...pool].map((connection) => connection.end()));
  }
}

export async function testUsage({ http, json, chat, chatRun, eventually, a, b, ownerA, ownerB, scriptRun }) {
  const report = (filters = {}) => json(`${usage}?${new URLSearchParams(filters)}`, admin);
  const budgetPath = (workspace) => `${usage}/budget?workspace=${workspace}`;
  const setBudget = async (workspace, limits) => {
    const old = await json(budgetPath(workspace), admin);
    return json(budgetPath(workspace), { ...admin, data: { limits, reason: "A3 budget regression",
      expectedVersion: old.version, expectedPlatformVersion: old.platformVersion } });
  };
  const finish = (request, owner) => eventually(() => chatRun(request, owner), (row) => terminal.includes(row?.status));

  await http(usage, { ...ownerA, expect: 401 });
  const platform = await json(`${usage}/budget`, admin);
  assert.deepEqual(platform.effective, {});
  assert.equal(platform.timezone, "Asia/Shanghai");
  const platformSave = (budget, limits) => json(`${usage}/budget`, { ...admin, data: {
    limits, expectedVersion: budget.version, expectedPlatformVersion: budget.platformVersion, reason: "Platform inheritance fixture",
  } });
  await platformSave(platform, { monthToolCalls: 999999 });
  assert.equal((await json(budgetPath(b.workspaceId), admin)).effective.monthToolCalls, 999999);
  await platformSave(await json(`${usage}/budget`, admin), {});
  await testLedger({ json, report, setBudget, b });

  const measured = await chat(ownerA.account, "A3 reported model usage");
  assert.equal((await finish(measured, ownerA)).status, "completed");
  const actual = await report({ workspace: a.workspaceId, run: measured.runId, model: "qwen" });
  assert.equal(actual.summary.modelCalls, 1);
  assert.equal(actual.summary.reportedTokens, 17);
  assert.equal(actual.summary.tokens, 17);
  assert.equal(actual.items[0].quality, "reported");
  const script = await report({ workspace: b.workspaceId, run: scriptRun, kind: "automation" });
  assert.equal(script.summary.toolCalls, 1);
  assert.equal(script.summary.modelCalls, 0);
  assert.ok((await (await http(`/admin/usage?workspace=${a.workspaceId}&run=${measured.runId}`, admin)).text()).includes("供应商回报"));

  const measuredAnswer = (await finish(measured, ownerA)).answer;
  const fullLimit = Number(measuredAnswer.split(" ").at(-1));
  assert.ok(fullLimit > 100, measuredAnswer);
  const inputEstimate = actual.items[0].reservedTokens - fullLimit;
  await setBudget(a.workspaceId, { runTokens: inputEstimate + 50 });
  try {
    const capped = await chat(ownerA.account, "A3 reported model usage");
    assert.equal((await finish(capped, ownerA)).answer, "A3 provider output limit 50");
    assert.equal((await report({ workspace: a.workspaceId, run: capped.runId })).summary.tokens, 17);
  } finally { await setBudget(a.workspaceId, {}); }

  const blockedModel = await setBudget(a.workspaceId, { runModelCalls: 0 });
  await http(budgetPath(a.workspaceId), { ...admin, expect: 409, data: {
    limits: {}, reason: "stale version", expectedVersion: randomUUID(),
    expectedPlatformVersion: (await json(`${usage}/budget`, admin)).platformVersion,
  } });
  try {
    const denied = await chat(ownerA.account, "A3 should block this model request");
    assert.equal((await finish(denied, ownerA)).error, "runModelCallsExceeded");
    const deniedRows = await report({ workspace: a.workspaceId, run: denied.runId });
    assert.equal(deniedRows.summary.modelCalls, 0);
    assert.equal(deniedRows.items[0].state, "denied");
    assert.equal(deniedRows.summary.reservedCalls, 0);
    const other = await chat(ownerB.account, "A3 reported model usage");
    assert.equal((await finish(other, ownerB)).status, "completed");
  } finally {
    assert.equal((await json(budgetPath(a.workspaceId), admin)).version, blockedModel.version);
    await setBudget(a.workspaceId, {});
  }

  const tool = process.env.P5_CHAT_SANDBOX === "1" ? "save_workspace_file" : "write_workspace_file";
  const name = "a3-budget-denied.txt";
  const content = "budget fixture";
  const steps = tool === "save_workspace_file" ? [
    { name: "write", args: { name, content } }, { name: tool, args: { name, path: name } },
  ] : [{ name: tool, args: { name, content } }];
  const gated = await chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify({ account: "a", steps }));
  const { approval } = await eventually(() => chatRun(gated, ownerA), (row) => Boolean(row?.approval));
  const pending = await report({ workspace: a.workspaceId, run: gated.runId });
  assert.ok(!pending.items.some((entry) => entry.tool === tool));
  assert.equal(pending.summary.reservedCalls, 0);
  await setBudget(a.workspaceId, { runToolCalls: 0 });
  try {
    await json(`/api/workbench/runs/${gated.runId}/approval`, { ...ownerA, data: { id: approval.id, decision: "approve" } });
    assert.equal((await finish(gated, ownerA)).error, "runToolCallsExceeded");
    const after = await report({ workspace: a.workspaceId, run: gated.runId });
    assert.equal(after.items.find((entry) => entry.tool === tool)?.state, "denied");
    await http(`/api/workbench/files?name=${name}`, { ...ownerA, expect: 404 });
  } finally { await setBudget(a.workspaceId, {}); }

  await setBudget(a.workspaceId, { runModelCalls: process.env.P5_CHAT_SANDBOX === "1" ? 2 : 1 });
  try {
    const partial = await chat(ownerA.account, "publish test file");
    const result = await finish(partial, ownerA);
    assert.equal(result.status, "failed");
    assert.equal(result.error, "runModelCallsExceeded");
    assert.equal(result.artifacts.length, 1);
    const download = `/api/workbench/artifacts/${result.artifacts[0].id}/download`;
    assert.match(await (await http(download, ownerA)).text(), /P5 synthetic artifact/);
    await http(download, { ...ownerB, expect: 404 });
  } finally { await setBudget(a.workspaceId, {}); }
  console.log("A3 concurrent reservations, release, unknown settlement, attribution, monthly rollover and live Worker budget enforcement passed");
}
