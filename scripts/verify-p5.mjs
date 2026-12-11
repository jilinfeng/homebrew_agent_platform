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

// Run against the isolated, upgraded fixture described in the P5 implementation checklist.
const { P5_TEST_URL, P5_TEST_FIXTURE, P5_TEST_ACCOUNT_PASSWORD, WORKBENCH_WEB_DB_PASSWORD, WORKBENCH_WORKER_DB_PASSWORD } = process.env;
const base = new URL(P5_TEST_URL);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.match(process.env.PGDATABASE, /^p5_/);
assert.ok(P5_TEST_ACCOUNT_PASSWORD && WORKBENCH_WEB_DB_PASSWORD && WORKBENCH_WORKER_DB_PASSWORD);
const fixture = JSON.parse(await readFile(P5_TEST_FIXTURE, "utf8"));
const { a, b } = fixture;
const members = "/api/workspaces/members";
const api = "/api/workbench";
const automations = "/api/automations";
const sessions = new Map();

async function http(path, { account, workspace, data, method, expect = 200, headers: extra } = {}) {
  const headers = { ...extra };
  if (account) headers.cookie = sessions.get(account);
  if (workspace) headers["x-workbench-workspace"] = workspace;
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
    headers.origin = base.origin;
  }
  const response = await fetch(new URL(path, base), {
    method: method ?? (data === undefined ? "GET" : "POST"),
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  });
  if (![expect].flat().includes(response.status)) {
    throw new Error(`${account ?? "anonymous"} ${path}: expected ${expect}, received ${response.status} ${await response.text()}`);
  }
  return response;
}

async function json(path, options) {
  return (await http(path, options)).json();
}

async function member(account, workspace, user, action, expect = 200) {
  return json(members, { account, workspace, data: { email: `${user}@example.test`, action }, expect });
}

async function chat(account, workspace, prompt, id = randomUUID(), workspaceWrites = false, projectId = null) {
  const runId = randomUUID();
  await json("/api/chat", { account, workspace, data: { id, runId, model: "qwen", prompt, workspaceWrites, projectId }, expect: 202 });
  return { id, runId };
}

async function eventually(operation, check) {
  for (let n = 0; n < 220; n++) {
    const value = await operation();
    if (check(value)) return value;
    await delay(120);
  }
  throw new Error("Timed out waiting for an expected test result");
}

async function scope(client, userId, workspace) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('workbench.actor', $1, true), set_config('workbench.workspace', $2, true)",
    [userId, workspace]);
}

async function checkTenantWrites(client, table, other) {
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
    const controlTables = ["p1_tenants", "p1_workspaces", "p5_members", "p5_chat_sandbox_slots", "p5_chat_sandbox_turns"];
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
        assert.deepEqual((await client.query("SELECT user_id FROM p5_members")).rows, [{ user_id: target.userId }]);
        assert.equal((await client.query("SELECT id FROM p1_tenants")).rowCount, 1);
      }
      for (const table of tables) {
        const { rows: [entry] } = await client.query(`SELECT array_agg(DISTINCT workspace_id) AS owners FROM ${table}`);
        assert.deepEqual(entry.owners, [target.workspaceId], `${role}: ${table}`);
        await checkTenantWrites(client, table, other);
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
        INSERT INTO p1_runs(id, session_id, workspace_id, actor_id, model, locale, prompt, status)
        VALUES ($1, $2, $3, $4, 'qwen', 'en', 'quota fixture', 'running')`,
      [id, session, target.workspaceId, target.userId]);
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
  console.log("Across separate Worker connections: one active slot per tenant, waiting cap and global cap, scoped release and slot reuse passed");
}

for (const [index, account] of ["owner-a", "owner-b", "admin-a", "member-a", "dual-a"].entries()) {
  if (index === 3) await delay(11000); // Better Auth throttles sign-ins from the same address.
  const response = await http("/api/auth/sign-in/email", {
    data: { email: `${account}@example.test`, password: P5_TEST_ACCOUNT_PASSWORD },
  });
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  assert.ok(cookie, "Expected an HTTP session cookie");
  sessions.set(account, cookie);
}
const ownerA = { account: "owner-a", workspace: a.workspaceId };
const ownerB = { account: "owner-b", workspace: b.workspaceId };
const memberA = { account: "member-a", workspace: a.workspaceId };
const dual = { account: "dual-a", workspace: a.workspaceId };

await http("/api/workspaces", { expect: 401 });
assert.equal((await json("/api/workspaces", ownerA))[0].id, a.workspaceId);
await member("owner-a", a.workspaceId, "admin-a", "admin");
await member("admin-a", a.workspaceId, "member-a", "member");
await member("admin-a", a.workspaceId, "owner-a", "remove", 403);
await member("member-a", a.workspaceId, "dual-a", "member", 403);
await member("owner-a", a.workspaceId, "dual-a", "member");
await member("owner-b", b.workspaceId, "dual-a", "admin");
const access = new Map((await json("/api/workspaces", dual)).map(({ id, role }) => [id, role]));
assert.equal(access.get(a.workspaceId), "member");
assert.equal(access.get(b.workspaceId), "admin");
for (const [home, other, label] of [[a, b, "a"], [b, a, "b"]]) {
  const space = { account: "dual-a", workspace: home.workspaceId };
  assert.deepEqual((await json(`${api}/chats?q=legacy`, space)).map(({ id }) => id), [home.chat]);
  assert.equal((await json(`${api}/chats/${home.chat}`, { account: "dual-a" })).runs[0].seq, 2);
  assert.equal(await (await http(`${api}/files?name=same-name.txt`, space)).text(), `old workspace ${label}`);
  assert.equal(await (await http(`${api}/artifacts/${home.artifact}/download`, { account: "dual-a" })).text(),
    `# Historic artifact ${label}\n`);
  assert.equal(await (await http(`${automations}/runs/${home.report}/report`, { account: "dual-a" })).text(),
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
await http("/api/capabilities/context7", { ...memberA, method: "PATCH", data: { enabled: false }, expect: 403 });
await http(`${automations}/tasks`, { ...memberA, data: {}, expect: 403 });
console.log("HTTP login, workspace sharing, permissions and legacy links passed");

const isolationAdmin = new pg.Client();
await isolationAdmin.connect();
try {
  for (const tenant of [a, b]) {
    await isolationAdmin.query(`INSERT INTO p5_projects (id, workspace_id, name)
      VALUES ($1, $2, 'isolation fixture')`, [tenant.chat, tenant.workspaceId]);
    await isolationAdmin.query(`
      INSERT INTO p5_chat_artifact_staging
        (id, workspace_id, session_id, run_id, project_id, operation_id, name, content, size, sha256, position)
      SELECT $1, workspace_id, session_id, id, $2, 'isolation-fixture', 'isolation.txt', 'test', 4, $3, 0
      FROM p1_runs WHERE session_id=$2 LIMIT 1`, [
      tenant.chat, tenant.chat, createHash("sha256").update("test").digest("hex"),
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
await sandboxQuota();

const queued = await chat("member-a", a.workspaceId, "queued revocation");
await http(`${api}/runs/${queued.runId}/cancel`, { ...dual, data: {}, expect: 403 });
const own = await chat("member-a", a.workspaceId, "own cancellation");
await http(`${api}/runs/${own.runId}/cancel`, { ...memberA, data: {} });
await member("owner-a", a.workspaceId, "member-a", "remove");
await http(`${api}/runs/${queued.runId}/events`, { ...memberA, expect: 404 });

const makeTask = (options) => json(`${automations}/tasks`, {
  ...options, expect: 201, data: { id: randomUUID(), title: "P5 validation", kind: "manual", model: "qwen",
    scriptId: "text-summary", scriptInput: "same-name.txt" },
});
const [taskA, taskB] = await Promise.all([makeTask(ownerA), makeTask(ownerB)]);
const runNow = (options, task, id) =>
  json(`${automations}/tasks/${task.id}/run`, { ...options, expect: 202, data: { id } });
const [runA, runB] = await Promise.all([runNow(ownerA, taskA, randomUUID()), runNow(ownerB, taskB, randomUUID())]);
assert.deepEqual(await runNow(ownerA, taskA, runA.id), runA);
const revokedManual = await runNow({ account: "admin-a", workspace: a.workspaceId }, taskA, randomUUID());
await member("owner-a", a.workspaceId, "admin-a", "remove");
const deliver = await chat("owner-a", a.workspaceId, "publish test file");
const checkoutB = await chat("owner-b", b.workspaceId, "workspace B");
const { id: scheduleId } = await json(`${automations}/tasks`, {
  account: "dual-a", workspace: b.workspaceId, expect: 201,
  data: { id: randomUUID(), title: "Service-owned schedule", kind: "once", model: "qwen",
    fireAt: new Date(Date.now() + 7000).toISOString(), scriptId: "text-summary", scriptInput: "same-name.txt" },
});
const { id: cronId } = await json(`${automations}/tasks`, {
  account: "dual-a", workspace: b.workspaceId, expect: 201,
  data: { id: randomUUID(), title: "Service-owned Cron", kind: "cron", cron: "* * * * *", model: "qwen",
    scriptId: "text-summary", scriptInput: "same-name.txt" },
});
await member("owner-b", b.workspaceId, "dual-a", "remove");

const workerEnv = { ...process.env, PGUSER: "workbench_worker", PGPASSWORD: WORKBENCH_WORKER_DB_PASSWORD };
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
const startWorker = () => spawn(process.execPath, ["src/orchestrator/run-worker.js"], { stdio: "inherit", env: workerEnv });
let worker = startWorker();
try {
  const chatRun = (run, options) => json(`${api}/chats/${run.id}`, options).then((chat) =>
    chat.runs.find(({ id }) => id === run.runId));
  const result = await eventually(() => chatRun(deliver, ownerA), ({ status }) => status === "completed");
  assert.match(result.answer, /P5 synthetic reply/);
  assert.equal(result.artifacts.length, 1);
  assert.match(await (await http(`${api}/artifacts/${result.artifacts[0].id}/download`, ownerA)).text(), /P5 synthetic artifact/);
  assert.equal((await eventually(() => chatRun(checkoutB, ownerB), ({ status }) => status === "completed")).status, "completed");
  assert.equal((await eventually(() => chatRun(queued, ownerA), ({ status }) => status === "cancelled")).answer, "");
  assert.equal((await eventually(() => chatRun(own, ownerA), ({ status }) => status === "cancelled")).answer, "");
  const replay = await http(`${api}/runs/${deliver.runId}/events?after=0`, { ...ownerA, headers: { "last-event-id": "1" } });
  const events = await replay.text();
  assert.doesNotMatch(events, /^id: 1$/m);
  assert.match(events, /"status":"completed"/);

  const followUp = await chat("owner-a", a.workspaceId, "follow-up", deliver.id);
  assert.equal((await eventually(() => chatRun(followUp, ownerA), ({ status }) => status === "completed")).status, "completed");
  const legacy = await chat("owner-a", a.workspaceId, "continue legacy history", a.chat);
  assert.equal((await eventually(() => chatRun(legacy, ownerA), ({ status }) => status === "completed")).answer, "P5 synthetic reply");
  await member("owner-a", a.workspaceId, "member-a", "member");
  const slow = await chat("member-a", a.workspaceId, "slow test");
  const stream = await http(`${api}/runs/${slow.runId}/events`, memberA);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let chunks = "";
  while (!chunks.includes("First authorised chunk")) {
    const { value, done } = await reader.read();
    assert.equal(done, false, "Expected at least one authorized event before revocation");
    chunks += decoder.decode(value, { stream: true });
  }
  await member("owner-a", a.workspaceId, "member-a", "remove");
  const following = await reader.read();
  assert.equal(following.done, true, "SSE should close after membership revocation");
  await http(`${api}/runs/${slow.runId}/events`, { ...memberA, expect: 404 });
  await eventually(() => chatRun(slow, ownerA), ({ status }) => status === "cancelled");
  await http(`${api}/chats/${slow.id}`, { ...memberA, expect: 404 });

  const history = (options) => json(automations, options).then(({ runs }) => runs);
  for (const [run, options, content] of [[runA, ownerA, "old workspace a"], [runB, ownerB, "old workspace b"]]) {
    const output = await eventually(() => history(options).then((runs) => runs.find(({ id }) => id === run.id)),
      (row) => row?.status === "completed");
    assert.equal(output.artifacts.length, 1);
    const file = await http(`${api}/artifacts/${output.artifacts[0].id}/download`, options);
    assert.match(await file.text(), process.env.P5_CHAT_SANDBOX === "1" ? /Lines: 1/ : new RegExp(content));
  }
  await eventually(() => history(ownerA).then((runs) => runs.find(({ id }) => id === revokedManual.id)),
    (row) => row?.status === "cancelled");
  await eventually(() => history(ownerB).then((runs) => runs.find(({ task_id }) => task_id === scheduleId)),
    (row) => row?.source === "once" && row.status === "completed");
  const cron = await eventually(() => history(ownerB).then((runs) => runs.filter(({ task_id }) => task_id === cronId)),
    (runs) => runs.some(({ status }) => status === "completed"));
  assert.equal(cron.length, 1, "Concurrent Cron dispatch must enqueue a single occurrence");
  assert.equal(cron[0].source, "cron");
  console.log("Worker chat continuation, SSE replay and revocation, artifacts, idempotent manual runs, one-time and Cron schedules passed");
  await testToolApprovals({ http, json, chat, chatRun, eventually, member, ownerA, ownerB, memberA, dual, restart: async () => {
    worker.kill("SIGKILL");
    await once(worker, "exit");
    worker = startWorker();
  } });
  if (process.env.P5_CHAT_SANDBOX === "1") {
    // Existing P5 scenarios exercise other behavior across many tool calls. A
    // test-only reviewer approves only calls present in that scenario's fixture.
    const reviewers = [];
    const stopReview = new AbortController();
    async function fixtureChat(account, workspace, prompt, ...options) {
      const run = await chat(account, workspace, prompt, ...options);
      const { steps } = JSON.parse(prompt.slice("P5 sandbox fixture ".length));
      const review = async () => {
        const owner = { account, workspace };
        while (!stopReview.signal.aborted) {
          // A revocation scenario deliberately removes the requester's access.
          const row = await chatRun(run, owner).catch((error) => {
            if (/received 404/.test(error.message)) return null;
            throw error;
          });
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
      await testChatSandbox({ http, json, chat: fixtureChat, chatRun, eventually, ownerA, ownerB, member, startWorker,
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
} finally {
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill("SIGTERM");
    await once(worker, "exit");
  }
}

await member("owner-a", a.workspaceId, "admin-a", "admin");
await member("owner-a", a.workspaceId, "member-a", "member");
const transfer = async (user) => (await fetch(new URL(members, base), {
  method: "POST", headers: { origin: base.origin, cookie: sessions.get("owner-a"), "Content-Type": "application/json",
    "x-workbench-workspace": a.workspaceId },
  body: JSON.stringify({ email: `${user}@example.test`, action: "transfer" }),
})).status;
const results = await Promise.all([transfer("admin-a"), transfer("member-a")]);
assert.deepEqual(results.toSorted(), [200, 403]);
const newOwner = (await json(members, ownerA)).filter(({ role }) => role === "owner");
assert.equal(newOwner.length, 1);
await member(newOwner[0].email.split("@")[0], a.workspaceId, "owner-a", "transfer");
assert.equal((await json(members, ownerA)).find(({ role }) => role === "owner").email, "owner-a@example.test");
console.log("Concurrent ownership transfer passed");
