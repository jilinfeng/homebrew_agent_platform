import { verifySidebar } from "./verify-sidebar.mjs";
import { verifyConnectors } from "./verify-connectors.mjs";
import { testMemory } from "./verify-memory.mjs";
import { testChatImages } from "./verify-chat-images.mjs";
import { testOperations } from "./verify-operations.mjs";
import { evaluate, recordCase } from "./evaluation-report.mjs";
import { testResources } from "./verify-resources.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { testChatSandbox } from "./verify-p5-chat.mjs";
import { testToolApprovals } from "./verify-tool-approvals.mjs";
import { testProjects } from "./verify-p5-projects.mjs";
import { testAdmin } from "./verify-admin.mjs";
import { testConfiguration } from "./verify-configuration.mjs";
import { testUsage } from "./verify-usage.mjs";
import { testNotifications } from "./verify-notifications.mjs";

// Run against the two private workspaces seeded in a disposable PostgreSQL instance.
const { P5_TEST_URL, P5_TEST_FIXTURE, P5_TEST_ACCOUNT_PASSWORD, WORKBENCH_WEB_DB_PASSWORD, WORKBENCH_WORKER_DB_PASSWORD } = process.env;
const base = new URL(P5_TEST_URL);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.match(process.env.PGDATABASE, /^p5_/);
assert.ok(P5_TEST_ACCOUNT_PASSWORD && WORKBENCH_WEB_DB_PASSWORD && WORKBENCH_WORKER_DB_PASSWORD);
const fixture = JSON.parse(await readFile(P5_TEST_FIXTURE, "utf8"));
const { a, b } = fixture;
const api = "/api/workbench";
const automations = "/api/automations";
const sessions = new Map();
const httpTimeout = process.env.P5_TEST_REAL_SANDBOX === "1" ? 45000 : 15000;
const settleTimeout = process.env.P5_TEST_REAL_SANDBOX === "1" ? 120000 : 30000;

async function http(path, { account, data, body, method, expect = 200, headers: extra } = {}) {
  const headers = { ...extra };
  if (account) headers.cookie = sessions.get(account);
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (data !== undefined || body) headers.origin ??= base.origin;
  const response = await fetch(new URL(path, base), {
    method: method ?? (data === undefined && !body ? "GET" : "POST"),
    headers,
    body: data === undefined ? body : JSON.stringify(data),
    signal: AbortSignal.timeout(httpTimeout),
  });
  if (![expect].flat().includes(response.status)) {
    throw new Error(`${account ?? "anonymous"} ${path}: expected ${expect}, received ${response.status} ${await response.text()}`);
  }
  return response;
}

async function json(path, options) {
  return (await http(path, options)).json();
}

async function chat(account, prompt, id = randomUUID(), projectId = null, execution = {}) {
  const runId = randomUUID();
  await json("/api/chat", { account, data: { id, runId, model: "qwen", prompt, projectId, ...execution }, expect: 202 });
  return { id, runId };
}

async function eventually(operation, check) {
  const deadline = performance.now() + settleTimeout;
  let value;
  do {
    value = await operation();
    if (check(value)) return value;
    await delay(120);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for an expected test result (last status: ${value?.status ?? "unavailable"}, error: ${value?.error ?? "none"})`);
}

async function scope(client, userId, workspace) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('workbench.actor', $1, true), set_config('workbench.workspace', $2, true)",
    [userId, workspace]);
}

async function checkForeignWrites(client, table, other) {
  const { rows: [{ column }] } = await client.query(`
    SELECT (SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0
      AND NOT attisdropped AND has_column_privilege(current_user, $1::text, attname::text, 'UPDATE') ORDER BY attnum LIMIT 1) AS column`, [table]);
  const statements = [
    [`INSERT INTO "${table}" (workspace_id) VALUES ($1)`, false],
    [`UPDATE "${table}" SET "${column ?? "workspace_id"}" = "${column ?? "workspace_id"}" WHERE workspace_id = $1`, Boolean(column)],
    [`DELETE FROM "${table}" WHERE workspace_id = $1`, (table === "p3_memories" && client.user === "workbench_web") ||
      (table === "p5_chat_artifact_staging" && client.user === "workbench_worker")],
  ];
  for (const [statement, canRun] of statements) {
    await client.query("SAVEPOINT cross_workspace_write");
    if (canRun) {
      assert.equal((await client.query(statement, [other.workspaceId])).rowCount, 0, statement);
    } else {
      await assert.rejects(client.query(statement, [other.workspaceId]), { code: "42501" }, statement);
      await client.query("ROLLBACK TO SAVEPOINT cross_workspace_write");
    }
    await client.query("RELEASE SAVEPOINT cross_workspace_write");
  }
}

async function databaseIsolation(role, password) {
  const client = new pg.Client({ user: role, password });
  await client.connect();
  try {
    const { rows: [flags] } = await client.query(`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    assert.deepEqual(flags, { rolsuper: false, rolbypassrls: false });
    const tables = ["p1_sessions", "p1_runs", "p1_events", "artifacts", "p2_tasks", "p2_runs",
      "p3_skills", "p3_skill_versions", "p3_memories", "p3_context7", "p5_projects"];
    if (role === "workbench_worker") tables.push("p5_model_credentials", "p5_chat_artifact_staging");
    const { rows } = await client.query(`
      SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY($1) AND relowner <> current_user::regrole
    `, [tables]);
    assert.equal(rows.length, tables.length);
    assert.ok(rows.every(({ relrowsecurity }) => relrowsecurity));
    const controlTables = ["p1_workspaces", "p5_chat_sandbox_slots", "p5_chat_sandbox_turns"];
    const controls = await client.query("SELECT relrowsecurity FROM pg_class WHERE relname = ANY($1)", [controlTables]);
    assert.equal(controls.rowCount, controlTables.length);
    assert.ok(controls.rows.every(({ relrowsecurity }) => relrowsecurity));
    await assert.rejects(client.query("SELECT * FROM p5_chat_sandbox_slots"), { code: "42501" });
    if (role === "workbench_web") {
      await assert.rejects(client.query("SELECT * FROM p5_model_credentials"), { code: "42501" });
      await assert.rejects(client.query("SELECT * FROM p5_chat_artifact_staging"), { code: "42501" });
    }

    for (const [target, other, close] of [[a, b, "COMMIT"], [b, a, "ROLLBACK"]]) {
      await scope(client, target.userId, target.workspaceId);
      if (role === "workbench_web") {
        assert.deepEqual((await client.query("SELECT id FROM p1_workspaces")).rows, [{ id: target.workspaceId }]);
      }
      for (const table of tables) {
        const { rows: [entry] } = await client.query(`SELECT array_agg(DISTINCT workspace_id) AS owners FROM ${table}`);
        assert.deepEqual(entry.owners, [target.workspaceId], `${role}: ${table}`);
        await checkForeignWrites(client, table, other);
      }
      const [update, column] = role === "workbench_web" ? ["p1_sessions", "updated_at"] : ["p2_runs", "finished_at"];
      assert.equal((await client.query(`UPDATE ${update} SET ${column} = clock_timestamp() WHERE workspace_id = $1`,
        [other.workspaceId])).rowCount, 0);
      if (role === "workbench_web") {
        assert.equal((await client.query("DELETE FROM p3_memories WHERE workspace_id = $1", [other.workspaceId])).rowCount, 0);
      }
      await client.query(close);
      assert.equal((await client.query("SELECT * FROM p1_sessions")).rowCount, 0);
    }

    await scope(client, a.userId, "not-a-uuid");
    assert.equal((await client.query("SELECT * FROM p1_sessions")).rowCount, 0);
    await client.query("ROLLBACK");
    if (role === "workbench_web") {
      await scope(client, a.userId, b.workspaceId);
      assert.equal((await client.query("SELECT * FROM p3_context7")).rowCount, 0);
      await client.query("ROLLBACK");
      await assert.rejects(client.query("SELECT * FROM workbench_scope.chat_candidates()"), { code: "42501" });
    }

    const insert = (workspace, task, relatedChat, skill) => client.query(`
      INSERT INTO p2_runs(id, workspace_id, task_id, chat_id, title, topic, model, source, skill_version_id)
      VALUES (gen_random_uuid(), $1, $2, $3, 'isolation test', '', 'qwen', 'manual', $4)
    `, [workspace, task, relatedChat, skill]);
    for (const [args, code] of [
      [[b.workspaceId, b.task, b.chat, b.skill], "42501"],
      [[a.workspaceId, b.task, a.chat, a.skill], "23503"],
      [[a.workspaceId, a.task, b.chat, a.skill], "23503"],
      [[a.workspaceId, a.task, a.chat, b.skill], "23503"],
    ]) {
      await scope(client, a.userId, a.workspaceId);
      await assert.rejects(insert(...args), { code });
      await client.query("ROLLBACK");
    }
    if (role === "workbench_worker") {
      await scope(client, a.userId, a.workspaceId);
      await assert.rejects(client.query(`
        INSERT INTO artifacts(id, workspace_id, session_id, run_id, name, format, size, sha256, position)
        VALUES (gen_random_uuid(), $1, $2, $3, 'out-of-scope.md', 'md', 1, repeat('0', 64), 8)
      `, [a.workspaceId, a.chat, b.run]), { code: "23503" });
      await client.query("ROLLBACK");
    }
  } finally {
    await client.end();
  }
}

async function sandboxQuota() {
  const admin = new pg.Client();
  const workers = Array.from({ length: 5 }, () => new pg.Client({
    user: "workbench_worker", password: WORKBENCH_WORKER_DB_PASSWORD,
  }));
  const cases = [a, a, a, a, b].map((target) => ({ target, id: randomUUID(), session: randomUUID() }));
  await Promise.all([admin, ...workers].map((client) => client.connect()));
  async function slot(index, operation, workspace = cases[index].target) {
    const client = workers[index];
    await scope(client, workspace.userId, workspace.workspaceId);
    try {
      const { rows: [{ value }] } = await client.query(`SELECT ${operation} AS value`, [cases[index].id]);
      return value;
    } finally {
      await client.query("COMMIT");
    }
  }
  const reserve = "workbench_scope.reserve_chat_sandbox($1)";
  const close = "workbench_scope.chat_sandbox_slot($1, true)";
  try {
    for (const { target, id, session } of cases) {
      await admin.query("INSERT INTO p1_sessions (id, workspace_id, title) VALUES ($1, $2, 'quota fixture')",
        [session, target.workspaceId]);
      await admin.query(`
        INSERT INTO p1_runs(id, session_id, workspace_id, model, locale, prompt, status)
        VALUES ($1, $2, $3, 'qwen', 'en', 'quota fixture', 'running')`,
      [id, session, target.workspaceId]);
    }
    assert.deepEqual(await Promise.all([slot(0, reserve), slot(4, reserve)]), ["active", "active"]);
    const waiting = await Promise.all([slot(1, reserve), slot(2, reserve), slot(3, reserve)]);
    assert.deepEqual(waiting.toSorted(), ["limited", "queued", "queued"]);
    assert.equal(await slot(0, close, b), "none");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM p5_chat_sandbox_slots WHERE active")).rows[0].n, 2);
    assert.equal(await slot(0, close), "active");
    const next = await Promise.all([slot(1, reserve), slot(2, reserve), slot(3, reserve)]);
    assert.equal(next.filter((state) => state === "active").length, 1);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM p5_chat_sandbox_slots WHERE active")).rows[0].n, 2);
  } finally {
    await admin.query("DELETE FROM p1_sessions WHERE id = ANY($1)", [cases.map(({ session }) => session)]);
    await Promise.all([admin, ...workers].map((client) => client.end()));
  }
  console.log("Across separate Worker connections: one active slot per private workspace, waiting cap and global cap, scoped release and slot reuse passed");
}

for (const account of ["owner-a", "owner-b", "fresh"]) {
  const response = await http("/api/auth/sign-in/email", {
    data: { email: `${account}@example.test`, password: P5_TEST_ACCOUNT_PASSWORD },
  });
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  assert.ok(cookie, "Expected an HTTP session cookie");
  sessions.set(account, cookie);
}
const ownerA = { account: "owner-a", workspace: a.workspaceId };
const ownerB = { account: "owner-b", workspace: b.workspaceId };

await http("/api/workspace", { expect: 401 });
const initialized = await Promise.all(Array.from({ length: 4 }, () => json("/api/workspace", { account: "fresh" })));
assert.ok(initialized[0].id && initialized.every(({ id }) => id === initialized[0].id));
assert.notEqual(initialized[0].id, a.workspaceId);
assert.notEqual(initialized[0].id, b.workspaceId);
const unconfigured = await json("/api/capabilities/context7", { account: "fresh" });
assert.equal(unconfigured.status, "missing");
assert.equal(unconfigured.manageUrl, null);
assert.deepEqual(await json("/api/workspace", ownerA), { id: a.workspaceId });
assert.deepEqual(await json("/api/workspace", ownerB), { id: b.workspaceId });
const foreignSelection = { ...ownerA, headers: { "x-workbench-workspace": b.workspaceId } };
assert.deepEqual(await json(`/api/workspace?workspace=${b.workspaceId}`, foreignSelection), { id: a.workspaceId });
assert.equal(await (await http(`${api}/files?name=same-name.txt&workspace=${b.workspaceId}`, foreignSelection)).text(), "old workspace a");
await json(`${api}/files?workspace=${b.workspaceId}`, {
  ...foreignSelection, data: { name: "private-write.txt", content: "owned by account A" },
});
assert.equal(await (await http(`${api}/files?name=private-write.txt`, ownerA)).text(), "owned by account A");
await http(`${api}/files?name=private-write.txt`, { ...ownerB, expect: 404 });
await http("/api/workspaces/members", { ...ownerA, expect: 404 });
for (const [home, other, label, space] of [[a, b, "a", ownerA], [b, a, "b", ownerB]]) {
  assert.deepEqual((await json(`${api}/chats?q=legacy`, space)).map(({ id }) => id), [home.chat]);
  assert.equal((await json(`${api}/chats/${home.chat}`, space)).runs[0].seq, 2);
  assert.equal(await (await http(`${api}/files?name=same-name.txt`, space)).text(), `old workspace ${label}`);
  assert.equal(await (await http(`${api}/artifacts/${home.artifact}/download`, space)).text(),
    `# Historic artifact ${label}\n`);
  assert.equal(await (await http(`${automations}/runs/${home.report}/report`, space)).text(),
    `# Old report ${label}\n`);
  await http(`${api}/chats/${other.chat}`, { ...space, expect: 404 });
  assert.equal((await json("/api/capabilities/memory", space))[0].id, home.memory);
  assert.equal((await json("/api/capabilities", space)).skills[0].id, home.skill);
  assert.equal((await json("/api/capabilities/context7", space)).hasCredential, true);
  assert.equal(createHash("sha256").update(await readFile(join(process.env.P1_DATA_DIR, home.sessionFile))).digest("hex"), home.sessionDigest);
  const schedule = (await json(automations, space)).tasks.find(({ id }) => id === home.scheduled);
  assert.deepEqual([schedule.kind, schedule.status, schedule.fire_at], ["once", "active", "2099-01-01T01:00:00.000Z"]);
}
await http(`${api}/artifacts/${b.artifact}/preview`, { account: "owner-a", expect: 404 });
await http(`${automations}/runs/${b.report}/report`, { account: "owner-a", expect: 404 });
await http(`${api}/runs/${b.run}/events`, { ...ownerA, expect: 404 });
await http(`${automations}/tasks/${b.task}/pause`, { ...ownerA, data: {}, expect: 404 });
await http(`/api/capabilities/skills/${b.skill}/attachment?path=references%2Fsecret.md`, { ...ownerA, expect: 404 });
console.log("Parallel workspace creation, account isolation and private resource links passed");

await testAdmin({ http, json, chat, sessions, a, b });

const isolationAdmin = new pg.Client();
await isolationAdmin.connect();
try {
  for (const fixture of [a, b]) {
    await isolationAdmin.query(`INSERT INTO p5_projects (id, workspace_id, name)
      VALUES ($1, $2, 'isolation fixture')`, [fixture.chat, fixture.workspaceId]);
    await isolationAdmin.query(`
      INSERT INTO p5_chat_artifact_staging
        (id, workspace_id, session_id, run_id, project_id, operation_id, name, content, size, sha256, position)
      SELECT $1, workspace_id, session_id, id, $2, 'isolation-fixture', 'isolation.txt', 'test', 4, $3, 0
      FROM p1_runs WHERE session_id=$2 LIMIT 1`, [
      fixture.chat, fixture.chat, createHash("sha256").update("test").digest("hex"),
    ]);
  }
  await databaseIsolation("workbench_web", WORKBENCH_WEB_DB_PASSWORD);
  await databaseIsolation("workbench_worker", WORKBENCH_WORKER_DB_PASSWORD);
} finally {
  await isolationAdmin.query("DELETE FROM p5_chat_artifact_staging WHERE id = ANY($1)", [[a.chat, b.chat]]);
  await isolationAdmin.query("DELETE FROM p5_projects WHERE id = ANY($1)", [[a.chat, b.chat]]);
  await isolationAdmin.end();
}
console.log("RLS, connection reuse and composite foreign keys passed with both database roles");
recordCase("workspaceIsolation", "passed");
await sandboxQuota();
const imageFixtureDb = new pg.Client();
await imageFixtureDb.connect();
try {
  await testChatImages({ http, json, ownerA, ownerB, ownerCookie: sessions.get(ownerA.account), fixtureDb: imageFixtureDb });
} finally {
  await imageFixtureDb.end();
}

const queued = await chat(ownerA.account, "queued cancellation");
await http(`${api}/runs/${queued.runId}/cancel`, { ...ownerB, data: {}, expect: 404 });
await http(`${api}/runs/${queued.runId}/cancel`, { ...ownerA, data: {} });

const makeTask = (options) => json(`${automations}/tasks`, {
  ...options, expect: 201, data: { id: randomUUID(), title: "P5 validation", kind: "manual", model: "qwen",
    scriptId: "text-summary", scriptInput: "same-name.txt" },
});
const [taskA, taskB] = await Promise.all([makeTask(ownerA), makeTask(ownerB)]);
const runNow = (options, task, id) =>
  json(`${automations}/tasks/${task.id}/run`, { ...options, expect: 202, data: { id } });
const [runA, runB] = await Promise.all([runNow(ownerA, taskA, randomUUID()), runNow(ownerB, taskB, randomUUID())]);
assert.deepEqual(await runNow(ownerA, taskA, runA.id), runA);
const deliver = await chat("owner-a", "publish test file");
const checkoutB = await chat("owner-b", "workspace B");
const { id: scheduleId } = await json(`${automations}/tasks`, {
  ...ownerB, expect: 201,
  data: { id: randomUUID(), title: "Service-owned schedule", kind: "once", model: "qwen",
    fireAt: new Date(Date.now() + 7000).toISOString(), scriptId: "text-summary", scriptInput: "same-name.txt" },
});
const { id: cronId } = await json(`${automations}/tasks`, {
  ...ownerB, expect: 201,
  data: { id: randomUUID(), title: "Service-owned Cron", kind: "cron", cron: "* * * * *", model: "qwen",
    scriptId: "text-summary", scriptInput: "same-name.txt" },
});

const workerEnv = { ...process.env, PGUSER: "workbench_worker", PGPASSWORD: WORKBENCH_WORKER_DB_PASSWORD };
const startWorker = () => spawn(process.execPath, ["--import", "./scripts/p5-feishu-fetch.mjs",
  "src/orchestrator/run-worker.js"], { stdio: "inherit", env: workerEnv });
let worker = startWorker();
try {
  const chatRun = (run, options) => json(`${api}/chats/${run.id}`, options).then((chat) =>
    chat.runs.find(({ id }) => id === run.runId));
  await eventually(() => chatRun(checkoutB, ownerB), ({ status }) => status === "completed");
  const dispatch = spawn(process.execPath, ["--input-type=module", "-e", `
    import { rawDatabase } from "./src/database/client.js";
    import { automationBoss } from "./src/automations/queue.js";
    import { dispatchCronTasks } from "./src/automations/tasks.js";
    const queue = await automationBoss().start();
    try {
      const minute = Math.floor(Date.now() / 60000) * 60000 + 60000;
      const previous = new Date(minute - 1000);
      const now = new Date(minute);
      await Promise.all([dispatchCronTasks(queue, previous, now), dispatchCronTasks(queue, previous, now)]);
    } finally {
      await queue.stop();
      await rawDatabase().end();
    }
  `], { stdio: "inherit", env: workerEnv });
  assert.equal((await once(dispatch, "exit"))[0], 0);
  const result = await eventually(() => chatRun(deliver, ownerA), ({ status }) => status === "completed");
  assert.match(result.answer, /P5 synthetic reply/);
  assert.equal(result.artifacts.length, 1);
  assert.match(await (await http(`${api}/artifacts/${result.artifacts[0].id}/download`, ownerA)).text(), /P5 synthetic artifact/);
  assert.equal((await eventually(() => chatRun(checkoutB, ownerB), ({ status }) => status === "completed")).status, "completed");
  assert.equal((await eventually(() => chatRun(queued, ownerA), ({ status }) => status === "cancelled")).answer, "");
  const replay = await http(`${api}/runs/${deliver.runId}/events?after=0`, { ...ownerA, headers: { "last-event-id": "1" } });
  const events = await replay.text();
  assert.doesNotMatch(events, /^id: 1$/m);
  assert.match(events, /"status":"completed"/);

  const followUp = await chat("owner-a", "follow-up", deliver.id);
  assert.equal((await eventually(() => chatRun(followUp, ownerA), ({ status }) => status === "completed")).status, "completed");
  const legacy = await chat("owner-a", "continue legacy history", a.chat);
  assert.equal((await eventually(() => chatRun(legacy, ownerA), ({ status }) => status === "completed")).answer, "P5 synthetic reply");
  const slow = await chat(ownerA.account, "slow test");
  const stream = await http(`${api}/runs/${slow.runId}/events`, ownerA);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let chunks = "";
  while (!chunks.includes("First authorised chunk")) {
    const { value, done } = await reader.read();
    assert.equal(done, false, "Expected at least one event before cancellation");
    chunks += decoder.decode(value, { stream: true });
  }
  await http(`${api}/runs/${slow.runId}/events`, { ...ownerB, expect: 404 });
  await http(`${api}/runs/${slow.runId}/cancel`, { ...ownerB, data: {}, expect: 404 });
  await http(`${api}/runs/${slow.runId}/cancel`, { ...ownerA, data: {} });
  await reader.cancel();
  await eventually(() => chatRun(slow, ownerA), ({ status }) => status === "cancelled");

  const history = (options) => json(automations, options).then(({ runs }) => runs);
  for (const [run, options, content] of [[runA, ownerA, "old workspace a"], [runB, ownerB, "old workspace b"]]) {
    const output = await eventually(() => history(options).then((runs) => runs.find(({ id }) => id === run.id)),
      (row) => row?.status === "completed");
    assert.equal(output.artifacts.length, 1);
    const file = await http(`${api}/artifacts/${output.artifacts[0].id}/download`, options);
    assert.match(await file.text(), process.env.P5_CHAT_SANDBOX === "1" ? /Lines: 1/ : new RegExp(content));
  }
  await eventually(() => history(ownerB).then((runs) => runs.find(({ task_id }) => task_id === scheduleId)),
    (row) => row?.source === "once" && row.status === "completed");
  const cron = await eventually(() => history(ownerB).then((runs) => runs.filter(({ task_id }) => task_id === cronId)),
    (runs) => runs.some(({ status }) => status === "completed"));
  assert.equal(cron.length, 1, "Concurrent Cron dispatch must enqueue a single occurrence");
  assert.equal(cron[0].source, "cron");
  await http(`${automations}/tasks/${cronId}/pause`, { ...ownerB, data: {} });
  console.log("Worker chat continuation, SSE replay and cancellation, artifacts, idempotent manual runs, one-time and Cron schedules passed");
  const authenticateOperator = async () => {
    const login = await http("/api/admin/auth/sign-in/email", { data: {
      email: "ops@example.test", password: P5_TEST_ACCOUNT_PASSWORD,
    } });
    const cookie = login.headers.getSetCookie().find((value) => value.startsWith("workbench-admin.session_token="));
    assert.ok(cookie);
    sessions.set("ops", cookie.split(";")[0]);
    await http("/api/admin/workspaces", { account: "ops" });
  };
  if (process.env.P5_TEST_CHROME) {
    await verifySidebar();
    await verifyConnectors();
  }
  await testMemory({ http, json, chat, chatRun, eventually, ownerA, ownerB });
  await evaluate("approvalRecovery", (onEvaluationRun) => testToolApprovals({
    http, json, chat, chatRun, eventually, ownerA, ownerB, workspaceId: a.workspaceId, onEvaluationRun,
    authenticateOperator, restart: async () => {
    worker.kill("SIGKILL");
    await once(worker, "exit");
    worker = startWorker();
  } }));
  if (process.env.P5_CHAT_SANDBOX === "1") {
    // Existing P5 scenarios exercise other behavior across many tool calls. A
    // test-only reviewer approves only calls present in that scenario's fixture.
    const reviewers = [];
    const stopReview = new AbortController();
    async function fixtureChat(account, prompt, ...options) {
      const run = await chat(account, prompt, ...options);
      const { steps } = JSON.parse(prompt.slice("P5 sandbox fixture ".length));
      const review = async () => {
        const owner = { account };
        while (!stopReview.signal.aborted) {
          const row = await chatRun(run, owner);
          if (!row || ["completed", "failed", "cancelled"].includes(row.status)) return;
          if (row.approval && !row.approvalDecision) {
            assert(steps.some((step) => step.name === row.approval.tool && isDeepStrictEqual(step.args, row.approval.args)));
            const response = await http(`${api}/runs/${run.runId}/approval`, {
              ...owner, data: { id: row.approval.id, decision: "approve" }, expect: [200, 409, 404],
            });
            if (response.status === 409) assert.equal((await response.json()).error, "approvalUnavailable");
          }
          await delay(150);
        }
      };
      reviewers.push(review().then(() => null, (error) => error));
      return run;
    }
    try {
      await testChatSandbox({ http, json, chat: fixtureChat, chatRun, eventually, ownerA, ownerB, startWorker,
        restartWorker: async (signal = "SIGKILL") => {
          if (worker.exitCode === null && worker.signalCode === null) {
            worker.kill(signal);
            await once(worker, "exit");
          }
          worker = startWorker();
        } });
      await testProjects({ http, json, chat: fixtureChat, chatRun, eventually, ownerA, ownerB, startWorker });
    } finally {
      stopReview.abort();
      for (const error of await Promise.all(reviewers)) if (error) throw error;
    }
  }
  await authenticateOperator();
  const adminConnector = await json("/api/capabilities/context7", {
    headers: { cookie: [sessions.get("owner-a"), sessions.get("ops")].join("; ") },
  });
  assert.equal(adminConnector.manageUrl, `/admin/configuration?workspace=${a.workspaceId}&tab=mcp`);
  await testConfiguration({ http, json, chat, chatRun, eventually, a, b, ownerA, ownerB });
  await testUsage({ http, json, chat, chatRun, eventually, a, b, ownerA, ownerB, scriptRun: runB.id });
  await evaluate("resourceRecovery", (onEvaluationRun) => testResources({
    http, json, chat, chatRun, eventually, a, b, ownerA, ownerB, startWorker, onEvaluationRun,
  }));
  await evaluate("operationsRecovery", (onEvaluationRun) => testOperations({ http, json, chat, chatRun, eventually,
    a, b, ownerA, onEvaluationRun,
  }));
  await authenticateOperator();
  await evaluate("notificationRecovery", (onEvaluationRun) => testNotifications({
    http, json, chat, chatRun, eventually, a, ownerA, ownerB, onEvaluationRun, restartWorker: async () => {
    worker.kill("SIGKILL");
    await once(worker, "exit");
    worker = startWorker();
  } }));
} finally {
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill("SIGTERM");
    await once(worker, "exit");
  }
}
