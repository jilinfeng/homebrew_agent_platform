import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { once } from "node:events";
import pg from "pg";

const root = "/api/admin/resources";
const admin = { account: "ops" };
const files = "/api/workbench/files";
const automations = "/api/automations";
const done = new Set(["completed", "cancelled", "failed"]);

export async function testResources({ http, json, chat, chatRun, eventually, a, b, ownerA, ownerB, startWorker, onEvaluationRun }) {
  const path = (workspace) => workspace ? `${root}?workspace=${workspace}` : root;
  const quota = (workspace) => json(path(workspace), admin);
  const update = (workspace, limits, before, expect = 200) => json(path(workspace), {
    ...admin, expect, data: { limits, reason: "A3 resource verification", expectedVersion: before.version,
      expectedPlatformVersion: before.platformVersion },
  });
  const set = async (workspace, limits) => update(workspace, limits, await quota(workspace));
  const hold = (account) => "P5 sandbox fixture " + JSON.stringify({
    account, steps: [], finishDelay: 15000,
  });
  const awaitRun = (run, owner) => eventually(() => chatRun(run, owner), (row) => done.has(row?.status));
  const cancel = (run, owner) => json(`/api/workbench/runs/${run.runId}/cancel`, { ...owner, data: {} });
  const initial = await quota();
  assert.deepEqual(initial.effective, { queue: 2, concurrency: 1, globalConcurrency: 2, chatSeconds: 180,
    automationSeconds: 140, cpuMillis: 1000, memoryMiB: 256, pids: 64 });
  await http(path(a.workspaceId), { ...ownerA, expect: 401 });
  assert.match(await (await http(`/admin/resources?workspace=${a.workspaceId}`, admin)).text(), /工作区覆盖值/);
  assert.deepEqual(await update(a.workspaceId, { globalConcurrency: 1 }, await quota(a.workspaceId), 400),
    { error: "invalidResourcePolicy" });

  const extraWorker = startWorker();
  const database = new pg.Client();
  await database.connect();
  try {
    const platform = { globalConcurrency: 1, globalQueue: 4 };
    await update(null, platform, initial);
    assert.deepEqual(await update(null, platform, initial, 409), { error: "staleResourcePolicy" });
    const blocker = await chat(ownerA.account, hold("a"));
    await eventually(() => chatRun(blocker, ownerA), (row) => row.status === "running");
    const requests = Array.from({ length: 3 }, () => ({ id: randomUUID(), runId: randomUUID(), prompt: "A3 waiting" }));
    const results = await Promise.all(requests.map((data) => http("/api/chat", { ...ownerA, data, expect: [202, 429] })));
    assert.deepEqual(results.map(({ status }) => status).toSorted(), [202, 202, 429]);
    const waiting = requests.filter((_, index) => results[index].status === 202);
    const blocked = requests.find((_, index) => results[index].status === 429);
    assert.deepEqual(await results.find(({ status }) => status === 429).json(), { error: "resourceWorkspaceQueueFull" });
    const denied = (await quota(a.workspaceId)).recent.find(({ id }) => id === blocked.runId);
    assert.equal(denied?.error, "resourceWorkspaceQueueFull");
    const task = await json(`${automations}/tasks`, { ...ownerB, expect: 201, data: {
      id: randomUUID(), title: "A3 queued script", kind: "manual", model: "qwen",
      scriptId: "text-summary", scriptInput: "same-name.txt",
    } });
    const automation = await json(`${automations}/tasks/${task.id}/run`, { ...ownerB, expect: 202, data: { id: randomUUID() } });
    await eventually(async () => (await database.query("SELECT resource_deferred FROM p2_runs WHERE id=$1",
      [automation.id])).rows[0], (row) => row.resource_deferred);
    assert.equal((await quota()).usage.globalActive, 1);
    assert.equal((await quota(a.workspaceId)).usage.waiting, 2);
    const teamB = await chat(ownerB.account, "A3 global waiting");
    const globalDenied = await json("/api/chat", { account: "fresh", expect: 429,
      data: { id: randomUUID(), runId: randomUUID(), prompt: "A3 global queue full" },
    });
    assert.deepEqual(globalDenied, { error: "resourceGlobalQueueFull" });
    const scheduled = await json(`${automations}/tasks`, { ...ownerA, expect: 201, data: {
      id: randomUUID(), title: "A3 queue denial on schedule", kind: "once", model: "qwen",
      fireAt: new Date(Date.now() + 2300).toISOString(),
    } });
    const trigger = await eventually(async () => (await json(automations, ownerA)).runs.find(({ task_id }) => task_id === scheduled.id),
      (row) => row?.status === "failed");
    assert.equal(trigger.error, "resourceWorkspaceQueueFull");
    await cancel(waiting[0], ownerA);
    const accepted = await json("/api/chat", { ...ownerA, data: blocked, expect: 202 });
    assert.equal(accepted.runId, blocked.runId);
    await cancel(blocker, ownerA);
    await awaitRun(blocker, ownerA);
    await Promise.all([...waiting, blocked].map((run) => awaitRun(run, ownerA)));
    assert.equal((await awaitRun(teamB, ownerB)).status, "completed");
    await eventually(async () => (await json(automations, ownerB)).runs.find(({ id }) => id === automation.id),
      (row) => row?.status === "completed");

    const target = "a3-resource-approval.txt";
    const sandbox = process.env.P5_CHAT_SANDBOX === "1";
    const tool = sandbox ? "save_workspace_file" : "write_workspace_file";
    const steps = sandbox ? [
      { name: "write", args: { name: target, content: "review" } }, { name: tool, args: { name: target, path: target } },
    ] : [{ name: tool, args: { name: target, content: "review" } }];
    const approval = await chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify({ account: "a", steps }));
    const checkpoint = await eventually(() => chatRun(approval, ownerA), (row) => row.approval?.tool === tool);
    await eventually(() => quota(a.workspaceId), ({ usage }) => usage.active === 0);
    const other = await chat(ownerA.account, "A3 same workspace after approval");
    assert.equal((await awaitRun(other, ownerA)).status, "completed");
    const resumeBlocker = await chat(ownerB.account, hold("b"));
    await eventually(() => chatRun(resumeBlocker, ownerB), (row) => row.status === "running");
    await json(`/api/workbench/runs/${approval.runId}/approval`, { ...ownerA,
      data: { id: checkpoint.approval.id, decision: "approve" } });
    await eventually(() => quota(a.workspaceId), ({ usage }) => usage.waiting === 1 && usage.active === 0);
    await http(`${files}?name=${target}`, { ...ownerA, expect: 404 });
    await cancel(resumeBlocker, ownerB);
    assert.equal((await awaitRun(approval, ownerA)).status, "completed");
    assert.equal(await (await http(`${files}?name=${target}`, ownerA)).text(), "review");

    const orphan = { id: randomUUID(), runId: randomUUID() };
    onEvaluationRun?.(orphan.runId);
    await database.query("BEGIN");
    await database.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'A3 crash')", [orphan.id, a.workspaceId]);
    await database.query(`
      INSERT INTO p1_runs(id,session_id,workspace_id,model,locale,prompt,status,resource_active)
      VALUES($1,$2,$3,'qwen','zh-CN','A3 crash','running',true)`, [orphan.runId, orphan.id, a.workspaceId]);
    await database.query("COMMIT");
    assert.equal((await awaitRun(orphan, ownerA)).error, "interrupted");
    assert.equal((await quota(a.workspaceId)).usage.active, 0);

    await set(a.workspaceId, { chatSeconds: 1, cpuMillis: 500, memoryMiB: 192, pids: 48 });
    const timed = await chat(ownerA.account, "A3 execution duration slow test");
    assert.equal((await awaitRun(timed, ownerA)).error, "timeout");
    assert.equal((await quota(a.workspaceId)).usage.active, 0);

    const project = await json("/api/projects", { ...ownerA, expect: 201,
      data: { name: "A3 storage", files: [{ path: "old.txt", content: "old" }] },
    });
    const gitProject = await json("/api/projects", { ...ownerA, expect: 201,
      data: { name: "A3 Git storage", git: true, files: [{ path: "old.txt", content: "old" }] },
    });
    const storage = (await quota(a.workspaceId)).storage;
    assert.ok(storage.images > 0);
    const used = storage.bytes;
    assert.equal(used, storage.files + storage.projects + storage.artifacts + storage.images + storage.memories);
    await set(a.workspaceId, { storageBytes: used + 6 });
    assert.deepEqual(await json(files + "?name=quota.bin", { ...ownerA, expect: 429,
      headers: { "Content-Type": "application/octet-stream" }, body: Buffer.alloc(7),
    }), { error: "resourceStorageFull" });
    await http(files + "?name=quota.bin", { ...ownerA, expect: 404 });
    const imageChat = randomUUID();
    const upload = new FormData();
    upload.set("message", JSON.stringify({ id: imageChat, runId: randomUUID(), model: "deepseek", projectId: gitProject.id }));
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#ffffff" } }).png().toBuffer();
    upload.append("images", new File([png], "over-quota.png", { type: "image/png" }));
    assert.deepEqual(await json("/api/chat", { ...ownerA, body: upload, expect: 429 }), { error: "resourceStorageFull" });
    await http("/api/workbench/chats/" + imageChat, { ...ownerA, expect: 404 });
    await assert.rejects(access(join(process.env.P1_DATA_DIR, "projects", a.workspaceId, gitProject.id, "worktrees", imageChat)),
      { code: "ENOENT" });
    const writes = await Promise.all(["one", "two"].map((part) => http(files, { ...ownerA,
      data: { name: `a3-${part}.txt`, content: "123456" }, expect: [200, 429],
    })));
    assert.deepEqual(writes.map(({ status }) => status).toSorted(), [200, 429]);
    assert.equal((await quota(a.workspaceId)).storage.bytes, used + 6);
    assert.deepEqual(await json("/api/chat", { ...ownerA, expect: 429,
      data: { id: randomUUID(), runId: randomUUID(), prompt: "A3 Git checkout", projectId: gitProject.id },
    }), { error: "resourceStorageFull" });
    assert.equal((await json(`/api/projects/${gitProject.id}/file?path=old.txt`, ownerA)).content, "old");
    assert.deepEqual(await json(`/api/projects/${project.id}/file`, { ...ownerA, expect: 429,
      data: { path: "old.txt", content: "growth denied" },
    }), { error: "resourceStorageFull" });
    assert.equal((await json(`/api/projects/${project.id}/file?path=old.txt`, ownerA)).content, "old");
    await http(`/api/projects/${project.id}/file`, { ...ownerA, data: { path: "old.txt", content: "ok" } });
    assert.match(await (await http(`/api/workbench/artifacts/${a.artifact}/download`, ownerA)).text(), /Historic artifact/);
    await http(files, { ...ownerB, data: { name: "a3-separate-storage.txt", content: "available in B" } });
    const delivery = await chat(ownerA.account, "A3 storage publish test file");
    assert.equal((await awaitRun(delivery, ownerA)).error, "resourceStorageFull");

    if (process.env.P5_CHAT_SANDBOX === "1") {
      const confined = await chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify({ account: "a", steps: [
        { name: "write", args: { name: "new.txt", content: "too much for this workspace" }, expect: "resourceStorageFull" },
        { name: "read", args: { name: "old.txt" }, expect: "ok" },
      ] }), randomUUID(), project.id);
      assert.match((await awaitRun(confined, ownerA)).answer, /P5 sandbox scenario passed/);
      await http(`/api/projects/${project.id}/file?path=new.txt`, { ...ownerA, expect: 404 });
    }
    const audit = await json(`/api/admin/audit?workspace=${a.workspaceId}`, admin);
    assert.ok(audit.items.some(({ action }) => action === "resource_policy"));
  } finally {
    if (extraWorker.exitCode === null && extraWorker.signalCode === null) {
      extraWorker.kill("SIGTERM");
      await once(extraWorker, "exit");
    }
    await database.end();
    await set(a.workspaceId, {});
    await update(null, initial.limits, await quota());
  }
  console.log("A3 resource policies, concurrent admission, approval slot release, timeout, files and artifact storage passed");
}
