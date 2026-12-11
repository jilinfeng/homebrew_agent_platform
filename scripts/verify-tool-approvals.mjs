import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

export async function testToolApprovals({ http, json, chat, chatRun, eventually, ownerA, ownerB, workspaceId, authenticateOperator, restart, onEvaluationRun }) {
  const name = "approval-review.txt";
  const file = "/api/workbench/files";
  const save = (content) => json(file, { ...ownerA, data: { name, content } });
  const filePath = (name) => file + "?name=" + encodeURIComponent(name);
  const read = async (filename = name) => (await http(filePath(filename), ownerA)).text();
  const tool = process.env.P5_CHAT_SANDBOX === "1" ? "save_workspace_file" : "write_workspace_file";
  const content = "reviewed";
  function requestSave({ filename = name, existing = true, reply, approvalMode, sessionId, proposed = content } = {}) {
    const steps = tool === "save_workspace_file" ? [
      ...(existing ? [{ name: "import_workspace_file", args: { name: filename } }] : []),
      { name: "write", args: { name: filename, content: proposed } },
      { name: tool, args: { path: filename, name: filename } },
    ] : [{ name: tool, args: { name: filename, content: proposed } }];
    return chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify({ account: "a", steps, ...reply }),
      sessionId, null, { approvalMode });
  }
  const pending = (run, oldId) => eventually(() => chatRun(run, ownerA), (row) => row.approval && row.approval.id !== oldId);
  const decide = (run, id, decision, options = ownerA, expect = 200) =>
    json("/api/workbench/runs/" + run.runId + "/approval", { ...options, expect, data: { id, decision } });
  const finish = (run) => eventually(() => chatRun(run, ownerA), (r) => ["failed", "cancelled", "completed"].includes(r.status));
  const newFile = "approval-new.txt";
  const creation = await requestSave({ filename: newFile, existing: false });
  const createApproval = (await pending(creation)).approval;
  assert.equal(createApproval.tool, tool);
  assert.equal(createApproval.args.name, newFile);
  assert.equal(createApproval.before, null);
  assert.equal(createApproval.content ?? createApproval.args.content, content);
  await http(filePath(newFile), { ...ownerA, expect: 404 });
  await decide(creation, createApproval.id, "approve");
  const created = await finish(creation);
  assert.equal(created.status, "completed");
  assert.equal(created.approvalMode, "ask");
  assert.equal(await read(newFile), content);

  const autoFile = "approval-auto.txt";
  const auto = await requestSave({ filename: autoFile, existing: false, approvalMode: "auto" });
  const autoResult = await finish(auto);
  assert.equal(autoResult.status, "completed");
  assert.equal(autoResult.approvalMode, "auto");
  assert.deepEqual(autoResult.approvalRecords.map(({ tool, target, outcome }) => ({ tool, target, outcome })),
    [{ tool, target: autoFile, outcome: "autoApproved" }]);
  assert.equal(await read(autoFile), content);
  const overwrite = await requestSave({ filename: autoFile, approvalMode: "auto", sessionId: auto.id, proposed: "auto updated" });
  assert.equal((await finish(overwrite)).status, "completed");
  assert.equal(await read(autoFile), "auto updated");
  const switchBack = await requestSave({ filename: autoFile, approvalMode: "ask", sessionId: auto.id });
  const switchedApproval = (await pending(switchBack)).approval;
  assert.equal(await read(autoFile), "auto updated");
  await decide(switchBack, switchedApproval.id, "reject");
  assert.equal((await finish(switchBack)).error, "approvalRejected");
  const invalidMode = await json("/api/chat", { ...ownerA, expect: 400, data: {
    id: randomUUID(), runId: randomUUID(), prompt: "Invalid approval mode", approvalMode: "always",
  } });
  assert.equal(invalidMode.error, "invalidApprovalMode");

  const recoveryFile = "approval-recovery.txt";
  const replyPrefix = "Continuing after approved save. ";
  const recovery = await requestSave({ filename: recoveryFile, existing: false, reply: { replyPrefix, finishDelay: 5000 } });
  onEvaluationRun?.(recovery.runId);
  const recoveryApproval = (await pending(recovery)).approval;
  await decide(recovery, recoveryApproval.id, "approve");
  await eventually(() => chatRun(recovery, ownerA), (r) => r.status === "running" && r.answer === replyPrefix);
  assert.equal(await read(recoveryFile), content);
  // A post-effect edit must survive resume, and a streamed reply prefix must appear only once.
  await json(file, { ...ownerA, data: { name: recoveryFile, content: "edited after approval" } });
  await restart();
  const resumed = await finish(recovery);
  assert.equal(resumed.status, "completed", JSON.stringify(resumed));
  assert.equal(resumed.answer, replyPrefix + "P5 sandbox scenario passed");
  assert.equal(await read(recoveryFile), "edited after approval");
  assert.deepEqual(resumed.approvalRecords, [
    { id: recoveryApproval.id, tool, target: recoveryFile, outcome: "executed" },
  ]);
  const recoveryEvents = await (await http("/api/workbench/runs/" + recovery.runId + "/events", ownerA)).text();
  assert.equal(recoveryEvents.match(/"approvalOutcome":"executed"/g)?.length, 1);
  assert.match(recoveryEvents, /"resetOutput":/);

  const rejectedFile = "approval-rejected.txt";
  const rejectedCreation = await requestSave({ filename: rejectedFile, existing: false });
  const rejectedApproval = (await pending(rejectedCreation)).approval;
  await decide(rejectedCreation, rejectedApproval.id, "reject");
  const rejected = await finish(rejectedCreation);
  assert.equal(rejected.error, "approvalRejected");
  assert.deepEqual(rejected.approvalRecords, [
    { id: rejectedApproval.id, tool, target: rejectedFile, outcome: "rejected" },
  ]);
  await http(filePath(rejectedFile), { ...ownerA, expect: 404 });

  await save("before");
  const run = await requestSave();
  const { approval } = await pending(run);
  assert.equal(approval.before, "before");
  assert.equal(approval.saved, undefined);
  assert.equal(await read(), "before");
  const another = await chat(ownerB.account, "Worker available while approval is pending");
  await eventually(() => chatRun(another, ownerB), (row) => row.status === "completed");
  await restart();
  assert.equal((await pending(run)).approval.id, approval.id);
  await decide(run, approval.id, "approve", ownerB, 409);
  // A long pause must not silently overwrite someone else's edit.
  await save("changed during review");
  await decide(run, approval.id, "approve");
  const updated = (await pending(run, approval.id)).approval;
  assert.equal(updated.before, "changed during review");
  assert.equal(updated.replaces, approval.id);
  await decide(run, approval.id, "approve", ownerA, 409);
  await decide(run, updated.id, "approve");
  const result = await finish(run);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.answer, "P5 sandbox scenario passed");
  assert.deepEqual(result.approvalRecords.map(({ outcome }) => outcome), ["changed", "executed"]);
  assert.equal(await read(), "reviewed");
  await decide(run, updated.id, "approve", ownerA, 409);
  const audit = await (await http("/api/workbench/runs/" + run.runId + "/events", ownerA)).text();
  assert.equal(audit.match(/"approvalOutcome":"executed"/g)?.length, 1);
  const denied = await requestSave();
  const waiting = await pending(denied);
  await decide(denied, waiting.approval.id, "reject");
  assert.equal((await finish(denied)).error, "approvalRejected");
  const db = new pg.Client();
  await db.connect();
  try {
    const expired = await requestSave();
    const expiry = (await pending(expired)).approval;
    await db.query("UPDATE p1_runs SET approval=jsonb_set(approval,'{expiresAt}',to_jsonb(now()-interval '1 hour')) WHERE id=$1", [expired.runId]);
    const expiredResult = await finish(expired);
    assert.equal(expiredResult.error, "approvalExpired");
    assert.deepEqual(expiredResult.approvalRecords, [{ id: expiry.id, tool, target: name, outcome: "expired" }]);
    const uncertain = await requestSave();
    const uncertainty = (await pending(uncertain)).approval;
    await db.query("UPDATE p1_runs SET approval_decision='approve', approval_executing=true WHERE id=$1", [uncertain.runId]);
    const uncertainResult = await finish(uncertain);
    assert.equal(uncertainResult.error, "approvalOutcomeUnknown");
    assert.deepEqual(uncertainResult.approvalRecords, [{ id: uncertainty.id, tool, target: name, outcome: "unknown" }]);
    assert.equal(await read(), "reviewed");

    const cancelled = await requestSave();
    const cancellation = (await pending(cancelled)).approval;
    await json("/api/workbench/runs/" + cancelled.runId + "/cancel", { ...ownerA, data: {} });
    const cancelledResult = await finish(cancelled);
    assert.equal(cancelledResult.status, "cancelled");
    assert.deepEqual(cancelledResult.approvalRecords, [{ id: cancellation.id, tool, target: name, outcome: "cancelled" }]);

    const blockedName = "approval-disabled.txt";
    const blocked = await requestSave({ filename: blockedName, existing: false });
    const proposal = (await pending(blocked)).approval;
    const policy = `/api/admin/workspaces/${workspaceId}/tool-policy`;
    const change = (disabled) => ({ tool, disabled, reason: "Workbench approval regression" });
    await http(policy, { ...ownerA, data: change(true), expect: 401 });
    await authenticateOperator();
    await json(policy, { account: "ops", data: change(true) });
    assert.deepEqual((await json(policy, { account: "ops" })).disabled, [tool]);
    const autoBlocked = await requestSave({ filename: "approval-auto-disabled.txt", existing: false, approvalMode: "auto" });
    assert.deepEqual((await finish(autoBlocked)).approvalRecords, []);
    await http(filePath("approval-auto-disabled.txt"), { ...ownerA, expect: 404 });
    await json(policy, { account: "ops", data: change(false) });
    await decide(blocked, proposal.id, "approve", ownerA, 409);
    const blockedResult = await finish(blocked);
    assert.equal(blockedResult.error, "toolDisabled");
    assert.deepEqual(blockedResult.approvalRecords, [{ id: proposal.id, tool, target: blockedName, outcome: "disabled" }]);
    await http(filePath(blockedName), { ...ownerA, expect: 404 });

    const configuration = `/api/admin/configuration?workspace=${workspaceId}`;
    const operator = { account: "ops" };
    const previous = await json(configuration, operator);
    const publish = (state, document) => json(configuration, { ...operator, data: { document,
      expectedVersion: state.version, expectedPlatformVersion: state.effective.platformVersion, reason: "Approval mode regression" } });
    await publish(previous, { ...previous.document, tools: { ...previous.document.tools, [tool]: 1 } });
    try {
      const forced = await requestSave({ filename: autoFile, approvalMode: "auto" });
      const review = (await pending(forced)).approval;
      assert.equal(await read(autoFile), "auto updated");
      await decide(forced, review.id, "approve");
      assert.equal((await finish(forced)).status, "completed");
      assert.equal(await read(autoFile), content);
    } finally {
      await publish(await json(configuration, operator), previous.document);
    }
  } finally { await db.end(); }
  console.log("Manual and automatic workspace approval, administrator policy, restart, target changes and cancellation passed");
}
