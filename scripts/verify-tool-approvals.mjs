import assert from "node:assert/strict";
import pg from "pg";

export async function testToolApprovals({ http, json, chat, chatRun, eventually, member, ownerA, ownerB, memberA, dual, restart }) {
  const name = "approval-review.txt";
  const file = "/api/workbench/files";
  const save = (content) => json(file, { ...ownerA, data: { name, content } });
  const filePath = (name) => file + "?name=" + encodeURIComponent(name);
  const read = async (filename = name) => (await http(filePath(filename), ownerA)).text();
  const tool = process.env.P5_CHAT_SANDBOX === "1" ? "save_workspace_file" : "write_workspace_file";
  const content = "reviewed";
  function requestSave({ actor = ownerA, filename = name, existing = true } = {}) {
    const steps = tool === "save_workspace_file" ? [
      ...(existing ? [{ name: "import_workspace_file", args: { name: filename } }] : []),
      { name: "write", args: { name: filename, content } },
      { name: tool, args: { path: filename, name: filename } },
    ] : [{ name: tool, args: { name: filename, content } }];
    return chat(actor.account, actor.workspace, "P5 sandbox fixture " + JSON.stringify({ tenant: "a", steps }));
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
  assert.equal((await finish(creation)).status, "completed");
  assert.equal(await read(newFile), content);

  const rejectedFile = "approval-rejected.txt";
  const rejectedCreation = await requestSave({ filename: rejectedFile, existing: false });
  const rejectedApproval = (await pending(rejectedCreation)).approval;
  await decide(rejectedCreation, rejectedApproval.id, "reject");
  assert.equal((await finish(rejectedCreation)).error, "approvalRejected");
  await http(filePath(rejectedFile), { ...ownerA, expect: 404 });

  await save("before");
  const run = await requestSave();
  const { approval } = await pending(run);
  assert.equal(approval.before, "before");
  assert.equal(approval.saved, undefined);
  assert.equal(await read(), "before");
  const another = await chat(ownerB.account, ownerB.workspace, "Worker available while approval is pending");
  await eventually(() => chatRun(another, ownerB), (row) => row.status === "completed");
  await restart();
  assert.equal((await pending(run)).approval.id, approval.id);
  await decide(run, approval.id, "approve", ownerB, 409);
  await decide(run, approval.id, "approve", dual, 409);
  // A long pause must not silently overwrite someone else's edit.
  await save("changed during review");
  await decide(run, approval.id, "approve");
  const updated = (await pending(run, approval.id)).approval;
  assert.equal(updated.before, "changed during review");
  await decide(run, approval.id, "approve", ownerA, 409);
  await decide(run, updated.id, "approve");
  const result = await finish(run);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.answer, "P5 sandbox scenario passed");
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
    await pending(expired);
    await db.query("UPDATE p1_runs SET approval=jsonb_set(approval,'{expiresAt}',to_jsonb(now()-interval '1 hour')) WHERE id=$1", [expired.runId]);
    assert.equal((await finish(expired)).error, "approvalExpired");
    const uncertain = await requestSave();
    await pending(uncertain);
    await db.query("UPDATE p1_runs SET approval_decision='approve', approval_executing=true WHERE id=$1", [uncertain.runId]);
    assert.equal((await finish(uncertain)).error, "approvalOutcomeUnknown");
    assert.equal(await read(), "reviewed");

    const cancelled = await requestSave();
    await pending(cancelled);
    await json("/api/workbench/runs/" + cancelled.runId + "/cancel", { ...ownerA, data: {} });
    assert.equal((await finish(cancelled)).status, "cancelled");
  } finally { await db.end(); }
  await member(ownerA.account, ownerA.workspace, memberA.account, "member");
  const revoked = await requestSave({ actor: memberA });
  const memberApproval = (await pending(revoked)).approval;
  await member(ownerA.account, ownerA.workspace, memberA.account, "remove");
  await decide(revoked, memberApproval.id, "approve", memberA, 404);
  assert.equal((await finish(revoked)).status, "cancelled");
  assert.equal(await read(), "reviewed");
  console.log("Workspace creation and overwrite approval verified, including rejection, restart, changed target, authorization, expiry and revocation");
}
