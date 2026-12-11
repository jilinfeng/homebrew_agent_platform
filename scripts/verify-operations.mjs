import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { fixedCases, suiteVersion } from "../src/admin/evaluation-suite.js";

const exec = promisify(execFile);
const admin = { account: "ops" };
const root = "/api/admin/operations";
const terminal = ["failed", "completed", "cancelled"];
const fakeHost = process.env.P5_CHAT_SANDBOX !== "1";

export async function testOperations({ http, json, chat, chatRun, eventually, a, b, ownerA, onEvaluationRun }) {
  const api = (kind, id, workspace = a.workspaceId) => `${root}/${workspace}/${kind}/${id}`;
  const action = (kind, id, action, { expect = 200, workspace = a.workspaceId, account = "ops" } = {}) =>
    json(api(kind, id, workspace), { account, expect, data: { action, reason: "A4 isolated operations verification" } });
  const health = () => json(root + "/health", admin);
  const finish = (run) => eventually(() => chatRun(run, ownerA), (row) => terminal.includes(row?.status));
  const database = new pg.Client();
  await database.connect();
  try {
    await http(root + "/health", { ...ownerA, expect: 401 });
    assert.match(await (await http("/admin/health", admin)).text(), /平台概览/);
    assert.ok((await health()).onlineWorkers >= 1);
    const slow = await chat(ownerA.account, "A4 private sentinel slow test");
    onEvaluationRun(slow.runId);
    await eventually(() => chatRun(slow, ownerA), (row) => row.status === "running");
    const detail = await json(api("chat", slow.runId), admin);
    assert.equal(detail.canCancel, true);
    assert.doesNotMatch(JSON.stringify(detail), /private sentinel|First authorised chunk/);
    const list = await json(`${root}?workspace=${a.workspaceId}&kind=chat&status=running`, admin);
    assert.ok(list.items.some(({ id }) => id === slow.runId));
    await action("chat", slow.runId, "cancelRun", { account: ownerA.account, expect: 401 });
    await action("chat", slow.runId, "cancelRun", { workspace: b.workspaceId, expect: 404 });
    await action("chat", slow.runId, "reclaimSandbox", { expect: 409 });
    await action("chat", slow.runId, "cancelRun");
    await action("chat", slow.runId, "cancelRun");
    assert.equal((await finish(slow)).status, "cancelled");
    assert.match(await (await http(`/admin/runs?workspace=${a.workspaceId}&run=${slow.runId}&kind=chat`, admin)).text(), /运行时间线/);
    const { items } = await json(`/api/admin/audit?run=${slow.runId}`, admin);
    assert.deepEqual(items.map(({ action }) => action), ["cancelRun"]);

    const task = await json("/api/automations/tasks", { ...ownerA, expect: 201, data: {
      id: randomUUID(), title: "A4 scheduled fixture", kind: "once", model: "qwen",
      fireAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    } });
    const prior = randomUUID();
    await database.query(`INSERT INTO p2_runs(id,workspace_id,task_id,title,topic,model,source,status)
      VALUES($1,$2,$3,'fixture','','qwen','manual','completed')`, [prior, a.workspaceId, task.id]);
    await action("automation", prior, "pauseSchedule");
    assert.equal((await json(api("automation", prior), admin)).opsPaused, true);
    const worker = new pg.Client({ user: "workbench_worker", password: process.env.WORKBENCH_WORKER_DB_PASSWORD });
    await worker.connect();
    try {
      const candidates = await worker.query("SELECT * FROM workbench_scope.task_candidates('once',NULL,$1)", [task.id]);
      assert.equal(candidates.rowCount, 0);
    } finally { await worker.end(); }
    await database.query("UPDATE p2_tasks SET fire_at=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
    await action("automation", prior, "resumeSchedule");
    const missed = await database.query("SELECT status,error FROM p2_runs WHERE task_id=$1 AND source='once'", [task.id]);
    assert.deepEqual(missed.rows, [{ status: "skipped", error: "schedulePaused" }]);

    const resourcePath = `/api/admin/resources?workspace=${a.workspaceId}`;
    const setStorage = async (limits) => {
      const before = await json(resourcePath, admin);
      await json(resourcePath, { ...admin, data: { limits, reason: "A4 delivery test", expectedVersion: before.version,
        expectedPlatformVersion: before.platformVersion } });
    };
    await setStorage({ storageBytes: 0 });
    let delivery;
    let deliveryId;
    let callCount;
    try {
      delivery = await chat(ownerA.account, "publish test file");
      onEvaluationRun(delivery.runId);
      assert.equal((await finish(delivery)).error, "resourceStorageFull");
      assert.equal((await json(api("chat", delivery.runId), admin)).canRetry, true);
      const { rows: [row] } = await database.query(`SELECT artifact_delivery->'files'->0->>'id' AS artifact,
        (SELECT count(*) FROM workbench_usage.ledger WHERE run_id=$1) AS calls
        FROM p1_runs WHERE id=$1`, [delivery.runId]);
      deliveryId = row.artifact;
      callCount = row.calls;
      assert.ok(deliveryId);
    } finally { await setStorage({}); }
    const afterDelivery = await chat(ownerA.account, "A4 continue after failed delivery", delivery.id);
    assert.equal((await finish(afterDelivery)).status, "completed");
    const sessionPath = async () => (await database.query("SELECT session_file FROM p1_sessions WHERE id=$1", [delivery.id])).rows[0].session_file;
    const currentSession = await sessionPath();
    await action("chat", delivery.runId, "retryDelivery");
    const recovered = await finish(delivery);
    assert.equal(recovered.status, "completed");
    assert.deepEqual(recovered.artifacts.map(({ id }) => id), [deliveryId]);
    assert.equal(await sessionPath(), currentSession);
    assert.equal((await database.query("SELECT count(*) FROM workbench_usage.ledger WHERE run_id=$1", [delivery.runId])).rows[0].count, callCount);
    await action("chat", delivery.runId, "retryDelivery", { expect: 409 });

    const uncertain = randomUUID();
    const session = randomUUID();
    await database.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'fixture')", [session, a.workspaceId]);
    await database.query(`INSERT INTO p1_runs(id,workspace_id,session_id,status,error,model,locale,prompt)
      VALUES($1,$2,$3,'failed','approvalOutcomeUnknown','qwen','zh-CN','redacted')`, [uncertain, a.workspaceId, session]);
    await action("chat", uncertain, "reviewApplied");
    await action("chat", uncertain, "retryDelivery", { expect: 409 });
    assert.ok((await json(api("chat", uncertain), admin)).events.some(({ detail }) => detail.action === "reviewApplied"));

    if (fakeHost) {
      await mkdir(join(process.env.P3_SANDBOX_SPOOL, "chat-requests"), { recursive: true });
      await mkdir(join(process.env.P3_SANDBOX_SPOOL, "chat-responses"), { recursive: true });
    }
    await database.query("INSERT INTO p5_chat_sandbox_slots(run_id,workspace_id,active) VALUES($1,$2,true)", [uncertain, a.workspaceId]);
    await action("chat", uncertain, "reclaimSandbox");
    await eventually(async () => {
      if (fakeHost) {
        const name = (await readdir(join(process.env.P3_SANDBOX_SPOOL, "chat-requests")))
          .find((file) => file.startsWith(uncertain.replaceAll("-", "")) && file.endsWith(".json"));
        if (name) {
          const request = await readFile(join(process.env.P3_SANDBOX_SPOOL, "chat-requests", name), "utf8").catch(() => null);
          if (request && JSON.parse(request).operation === "close") {
            await writeFile(join(process.env.P3_SANDBOX_SPOOL, "chat-responses", name), '{"status":"closed"}');
          }
        }
      }
      return json(api("chat", uncertain), admin);
    }, (row) => row.reclaim?.result === "reclaimed");
    assert.equal((await database.query("SELECT FROM p5_chat_sandbox_slots WHERE run_id=$1", [uncertain])).rowCount, 0);
    assert.ok((await json(`/api/admin/audit?run=${uncertain}`, admin)).items.some(({ action }) => action === "reclaimSandboxResult"));

    const aging = randomUUID();
    const waiting = randomUUID();
    const staleWorker = randomUUID();
    await database.query("SELECT pg_advisory_lock(hashtextextended($1,1571))", [aging]);
    await database.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'fixture')", [aging, a.workspaceId]);
    await database.query(`INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,created_at)
      VALUES($1,$2,$3,'qwen','zh-CN','fixture',clock_timestamp()-interval '6 minutes')`, [waiting, a.workspaceId, aging]);
    await database.query("INSERT INTO workbench_ops.workers(id,seen_at) VALUES($1,clock_timestamp()-interval '62 seconds')", [staleWorker]);
    await database.query(`INSERT INTO workbench_ops.connector_observations(workspace_id,connector,ok)
      SELECT $1,'glm',false FROM generate_series(1,3)`, [a.workspaceId]);
    try {
      const monitor = await exec(process.execPath, ["src/admin/monitor.js", "--once"], {
        env: { ...process.env, PGUSER: "workbench_worker", PGPASSWORD: process.env.WORKBENCH_WORKER_DB_PASSWORD },
      });
      const alerts = monitor.stderr.trim().split("\n").map(JSON.parse);
      assert.ok(alerts.some((row) => row.code === "queueWaitingTooLong" && row.id === waiting && row.adminPath));
      assert.ok(alerts.some((row) => row.code === "workerHeartbeatMissing" && row.workerId === staleWorker));
      assert.ok(alerts.some((row) => row.code === "connectorFailures" && row.connector === "glm"));
      const approvalId = randomUUID();
      const expiresAt = new Date(Date.now() + 300000).toISOString();
      await database.query(`UPDATE p1_runs SET status='running', approval=$2 WHERE id=$1`, [waiting, { id: approvalId, expiresAt }]);
      assert.notEqual((await health()).oldestQueue?.id, waiting);
      await database.query("UPDATE p1_runs SET approval_decision='approve' WHERE id=$1", [waiting]);
      await database.query(`INSERT INTO p1_events(run_id,workspace_id,seq,payload,recorded_at)
        VALUES($1,$2,1,$3,clock_timestamp()-interval '5 minutes')`,
        [waiting, a.workspaceId, { approvalId, approvalDecision: "approve" }]);
      assert.equal((await health()).oldestQueue?.id, waiting);

    } finally {
      await database.query("DELETE FROM p1_sessions WHERE id=$1", [aging]);
      await database.query("DELETE FROM workbench_ops.workers WHERE id=$1", [staleWorker]);
      await database.query("DELETE FROM workbench_ops.connector_observations WHERE workspace_id=$1 AND connector='glm'", [a.workspaceId]);
    }

    const backups = join(dirname(process.env.P5_TEST_FIXTURE), "backup-fixture");
    await mkdir(backups);
    const archives = ["postgres.dump", "workspace-data.tar.gz", "artifact-data.tar.gz"];
    const digest = createHash("sha256").update("synthetic backup").digest("hex");
    await Promise.all(archives.map((name) => writeFile(join(backups, name), "synthetic backup")));
    await writeFile(join(backups, "SHA256SUMS"), archives.map((name) => `${digest}  ${name}`).join("\n"));
    const backup = (await exec(process.execPath, ["src/admin/evidence.js", "backup", backups])).stdout.trim();
    await writeFile(join(backups, "restore.json"), JSON.stringify({
      backupId: backup, database: true, workspaceFiles: true, artifacts: true, accountIsolation: true,
    }));
    await exec(process.execPath, ["src/admin/evidence.js", "restore", join(backups, "restore.json")]);
    const proofs = await health();
    assert.equal(proofs.backup.archives, 3);
    assert.equal(proofs.restore.backupId, backup);

    const evidence = join(dirname(process.env.P5_TEST_FIXTURE), "ops-evaluation-fixture.json");
    await writeFile(evidence, JSON.stringify({ version: suiteVersion, mode: "stub-sandbox",
      cases: Object.keys(fixedCases).map((id) => ({ id, status: "passed", runId: delivery.runId })) }));
    const imported = (await exec(process.execPath, ["src/admin/evidence.js", "evaluation", evidence])).stdout.trim();
    const reports = await json(root + "/evaluations", admin);
    assert.ok(reports.items.some(({ id }) => id === imported));
    assert.match(await (await http("/admin/evaluations", admin)).text(), /固定回归评测/);
  } finally {
    await database.end();
  }
  console.log("A4 operations, tenant isolation, scheduler control, artifact-only recovery, sandbox reclamation, log alerts and report import passed");
}
