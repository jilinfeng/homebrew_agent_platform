// Run only against the disposable verify-workbench fixture database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { appendRunEvent } from "../src/workbench/chat/chats.js";
import { database, rawDatabase, withDatabaseScope } from "../src/database/client.js";
import { listMemories } from "../src/capabilities/memory.js";
import { checkMemories } from "../src/capabilities/memory-organizer.js";
import { memoryEndpoint, organizerTarget } from "../src/capabilities/memory-settings.js";

assert.equal(process.env.PGDATABASE, "p5_ci");
assert.equal(process.env.PGHOST, "127.0.0.1");
const admin = new pg.Client();
await admin.connect();
process.env.PGUSER = "workbench_worker";
process.env.PGPASSWORD = process.env.WORKBENCH_WORKER_DB_PASSWORD;
process.env.MEMORY_ORGANIZER_MODEL = "qwen";
process.env.QWEN_BASE_URL = "http://127.0.0.1:8000/v1";
const { a: { workspaceId: w } } = JSON.parse(await readFile(process.env.P5_TEST_FIXTURE));
const check = () => checkMemories(new AbortController().signal);
const session = randomUUID();
const temp = randomUUID();
const calls = [];
let beforeReply;
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers.Authorization, "Bearer synthetic-model-a");
  assert.equal(url, "http://127.0.0.1:8000/v1/chat/completions");
  calls.push(JSON.parse(options.body));
  await beforeReply?.();
  return Response.json({ choices: [{ message: { content: '{"keep":["u1"]}' } }], usage: { total_tokens: 411 } });
};
async function submit(prompt, chat = session) {
  const id = randomUUID();
  await admin.query(`INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,organizer_target)
    VALUES($1,$2,$3,'qwen','zh-CN',$4,$5)`, [id, w, chat, prompt, organizerTarget()]);
  return id;
}
async function finish(id) {
  await withDatabaseScope({ workspaceId: w }, () =>
    appendRunEvent(database(), id, { status: "completed" }, { status: "completed" }));
}
async function turn(prompt, chat) {
  const id = await submit(prompt, chat);
  await finish(id);
  return id;
}
async function age() {
  await admin.query("UPDATE memory_pending SET due=now()-interval '1 minute'");
  await admin.query("UPDATE p1_sessions SET updated_at=now()-interval '1 hour',last_finished=now()-interval '1 hour'");
}
try {
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,temporary) VALUES($1,$2,'test',false),($3,$2,'temporary',true)", [session,w,temp]);
  await turn("以后默认用英文回复");
  await admin.query("INSERT INTO memory_settings(workspace_id,endpoints,organizer) VALUES($1,$2,'qwen')",
    [w, { qwen: memoryEndpoint("qwen") }]);
  await turn("以后默认用英文回复", temp);
  const pending = async () => (await admin.query("SELECT FROM memory_pending WHERE workspace_id=$1", [w])).rowCount;
  const english = "以后默认用英文回复";
  for (const model of ["", "deepseek"]) {
    const startedBefore = await submit(english);
    process.env.MEMORY_ORGANIZER_MODEL = model;
    await finish(startedBefore);
    await turn(english);
    const startedDuring = await submit(english);
    process.env.MEMORY_ORGANIZER_MODEL = "qwen";
    await finish(startedDuring);
    assert.equal(await pending(), 0);
  }
  const originalUrl = process.env.QWEN_BASE_URL;
  process.env.QWEN_BASE_URL = "http://127.0.0.1:8001/v1";
  await turn(english);
  process.env.QWEN_BASE_URL = originalUrl;
  assert.equal(await pending(), 0);
  await turn("你好");
  await age();
  await check();
  assert.equal(calls.length, 0);
  const run = await turn("以后默认用简体中文回复");
  await check();
  assert.equal(calls.length, 0);
  await age();
  const results = await Promise.all([check(),check()]);
  assert.ok(results.includes("sent"), JSON.stringify(results));
  assert.equal(calls.length,1);
  assert.ok(!JSON.stringify(calls).includes("英文"));
  assert.equal(calls[0].tools, undefined);
  const items = await withDatabaseScope({workspaceId:w}, () => listMemories(w));
  assert.equal(items.find((item) => item.sourceRun === run).content, "默认使用简体中文回复");
  await check();
  assert.equal(calls.length,1);
  await turn("以后默认用表格输出");
  await age();
  await check();
  assert.equal(calls.length,1);
  assert.equal((await admin.query("SELECT charged_tokens FROM workbench_usage.ledger WHERE run_type='memory'")).rows[0].charged_tokens,"411");
  const expire = async () => {
    await admin.query("UPDATE workbench_usage.ledger SET created_at=now()-interval '25 hours' WHERE run_type='memory'");
    await age();
  };
  await expire();
  await admin.query("INSERT INTO workbench_usage.budgets(workspace_id,limits) VALUES($1,$2)", [w, {monthModelCalls:2}]);
  await check();
  assert.equal(calls.length,1);
  await admin.query("DELETE FROM workbench_usage.budgets WHERE workspace_id=$1", [w]);
  await age();
  beforeReply = () => admin.query("UPDATE memory_settings SET organizer=NULL WHERE workspace_id=$1", [w]);
  await check();
  assert.equal(calls.length,2);
  assert.equal((await admin.query("SELECT FROM p3_memories WHERE source_run IS NOT NULL")).rowCount,1);
  await admin.query("UPDATE memory_settings SET organizer='qwen',version=gen_random_uuid() WHERE workspace_id=$1", [w]);
  const project = randomUUID();
  const projectChat = randomUUID();
  await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,'reports')",[project,w]);
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'weekly',$3)",[projectChat,w,project]);
  beforeReply = null;
  const source = await turn("以后这个项目周报统一按自然周统计。", projectChat);
  await expire();
  await check();
  assert.equal(calls.length,3);
  const notes = await withDatabaseScope({workspaceId:w}, () => listMemories(w,project));
  assert.equal(notes[0].sourceRun,source);
  assert.equal(notes[0].title,"周报");
  await turn("以后默认用表格输出");
  await admin.query("UPDATE memory_settings SET organizer=NULL WHERE workspace_id=$1", [w]);
  assert.equal((await admin.query("SELECT FROM memory_pending")).rowCount,0);
  console.log("W6.3 real Worker role, idle threshold, scope, one send across workers, attribution, cooldown and opt-out passed");
} finally {
  await rawDatabase().end();
  await admin.end();
}
