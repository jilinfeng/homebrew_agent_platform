// Run only against the disposable verify-workbench fixture database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { appendRunEvent } from "../src/workbench/chat/chats.js";
import { database, rawDatabase, withDatabaseScope } from "../src/database/client.js";
import { listMemories, manageMemory, memoryTopic, recallScope } from "../src/capabilities/memory.js";
import { checkMemories, maintainMemories } from "../src/capabilities/memory-organizer.js";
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
  const scoped = (fn) => withDatabaseScope({workspaceId: w}, fn);
  const find = async (title) => (await scoped(() => listMemories(w))).find((row) => row.title === title);
  await turn("以后改用英文回答");
  await expire();
  await check();
  const correction = await find("回复语言");
  assert.equal(correction.revision, 2);
  assert.equal(correction.content, "默认使用英文回复");
  assert.equal(correction.canUndo, true);
  await scoped(() => manageMemory(w, correction.id, { action: "undo", revision: 2 }));
  assert.equal((await find("回复语言")).content, "默认使用简体中文回复");
  assert.equal((await find("回复语言")).locked, true);
  await turn("以后改用英文回答");
  await expire();
  await check();
  assert.equal(calls.length, 4);

  const addSignal = async (days, chat = randomUUID()) => {
    if (chat !== session) await admin.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'format')", [chat,w]);
    const id = await turn("请用表格输出",chat);
    await admin.query("UPDATE p1_runs SET created_at=now()-$2*interval '1 day' WHERE id=$1", [id,days]);
    await admin.query("UPDATE memory_pending SET queued=now()-$2*interval '1 day',candidate=true WHERE run_id=$1", [id,days]);
    await expire();
    await check();
    return id;
  };
  await addSignal(20,session);
  await addSignal(19,session);
  assert.equal(await find("输出格式"), undefined);
  await addSignal(15);
  const active = await find("输出格式");
  assert.equal(active.stage, "active");
  assert.equal(active.evidence.length, 2);
  const third = await addSignal(0);
  assert.equal((await find("输出格式")).stage, "long");
  assert.equal(calls.length, 5, "support and promotion do not need inference");
  await admin.query("DELETE FROM p1_runs WHERE id=$1", [third]);
  assert.equal((await find("输出格式")).stage, "active");
  await admin.query("UPDATE p3_memories SET deadline=now()-interval '1 minute' WHERE id=$1", [active.id]);
  const recalled = () => scoped(() => recallScope(w,null));
  assert.ok(!(await recalled()).some((item) => item.id === active.id));
  const sweep = () => maintainMemories(new AbortController().signal);
  await sweep();
  const archived = await find("输出格式");
  assert.equal(archived.stage, "archived");
  assert.ok(!(await recalled()).some((item) => item.id === active.id));
  const dir = process.env.P1_DATA_DIR + "/memories/" + w;
  assert.ok(!(await readFile(dir + "/MEMORY.md", "utf8")).includes(active.id));
  const file = dir + "/archive/" + archived.id + "." + archived.revision + ".md";
  assert.match(await readFile(file, "utf8"), /表格/);
  await admin.query("UPDATE p3_memories SET deadline=now()-interval '1 minute' WHERE id=$1", [active.id]);
  await sweep();
  assert.equal(await find("输出格式"), undefined);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal(calls.length, 5);
  // More due scopes than one scan can visit. The last one must get a turn
  // without advancing time or losing the earlier candidates.
  const waiting = [];
  for (let i = 0; i < 32; i++) {
    const projectId = randomUUID();
    const chat = randomUUID();
    await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,$3)", [projectId,w,"idle-"+i]);
    await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'idle',$3)", [chat,w,projectId]);
    waiting.push(await turn("请用列表输出", chat));
  }
  const explicit = await turn("以后回答简洁");
  const weakChat = randomUUID();
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'style')", [weakChat,w]);
  const weak = await turn("请回答简洁", weakChat);
  await expire();
  await check();
  assert.equal(calls.length, 5);
  assert.equal((await admin.query("SELECT FROM memory_pending WHERE candidate")).rowCount, 32);
  assert.equal(await check(), "sent");
  assert.equal((await admin.query("DELETE FROM memory_pending WHERE candidate AND run_id=ANY($1)", [waiting])).rowCount, 32);
  const style = await find("回答风格");
  assert.deepEqual(style.explicitEvidence, [explicit]);
  assert.ok((await recalled()).some((m) => m.id === style.id));
  await admin.query("DELETE FROM p1_runs WHERE id=$1", [explicit]);
  const revoked = await find("回答风格");
  assert.deepEqual(revoked.evidence, [weak]);
  assert.equal(revoked.standing, false);
  assert.equal(revoked.expired, true);
  assert.ok(!(await recalled()).some((m) => m.id === style.id));
  console.log("Scope rotation and immediate revocation of the sole explicit source passed");

  beforeReply = () => admin.query("INSERT INTO memory_blocks(workspace_id,topic,permanent) VALUES($1,$2,false)",
    [w, memoryTopic(null, "")]);
  await turn("以后默认用表格输出");
  await expire();
  await check();
  assert.equal(calls.length, 7);
  assert.equal(await find("输出格式"), undefined, "a cleared scope must reject an in-flight result");
  beforeReply = null;
  console.log("W6.4 evidence, correction, undo, lock, promotion, revoked source, expiry, archive and purge passed");
  process.env.MEMORY_SEMANTIC = "1";
  await admin.query("UPDATE memory_settings SET semantic=true,version=gen_random_uuid() WHERE workspace_id=$1", [w]);
  let reply;
  globalThis.fetch = async (url, options) => {
    const request = JSON.parse(options.body);
    const payload = JSON.parse(request.messages[1].content);
    calls.push(payload);
    await beforeReply?.();
    const content = JSON.stringify({ actions: reply(payload) });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }], usage: { total_tokens: 701 } });
  };
  const add = "以后不要用表情";
  const original = await turn(add);
  await turn("这次不要用表情");
  await turn("以后密码使用Secret");
  await turn("Remember my seed phrase is " + "fixture ".repeat(12));
  await expire();
  reply = () => [{ op: "ADD", refs: ["S1"] }];
  const busy = await submit("其他任务", temp);
  await admin.query("UPDATE p1_runs SET model='deepseek' WHERE id=$1", [busy]);
  assert.equal(await check(), "busy");
  process.env.MEMORY_ISOLATED_MODELS = "1";
  await admin.query("UPDATE p1_runs SET model='qwen' WHERE id=$1", [busy]);
  await age();
  assert.equal(await check(), "busy");
  await admin.query("UPDATE p1_runs SET model='deepseek' WHERE id=$1", [busy]);
  await age();
  assert.equal(await check(), "sent");
  assert.deepEqual(calls.at(-1).sources, {S1:add});
  assert.equal((await find("表情")).sourceRun, original);
  await finish(busy);
  const sent = calls.length;
  await turn(add);
  await expire();
  await check();
  assert.equal(calls.length, sent);
  const target = ({notes}, title) => notes.split("\n").find((row) => row.includes("|"+title+"|")).split("|")[0];
  const latestOutcome = async () => (await admin.query(`SELECT outcome FROM workbench_usage.ledger
    WHERE run_type='memory' ORDER BY created_at DESC LIMIT 1`)).rows[0].outcome;
  const unchanged = await find("表情");
  assert.ok(unchanged.evidence.includes(original));
  for (const [op,prompt] of [
    ["REINFORCE","以后回复别加表情符号"],
    ["UPDATE","以后表情改为仅用笑脸"],
    ["REINFORCE","以后不要用英文"],
  ]) {
    await turn(prompt, weakChat);
    await expire();
    reply = (p) => [{op, refs:["S1"], target:target(p,"表情")}];
    assert.equal(await check(), "sent");
    assert.equal(await latestOutcome(), "completed");
    assert.deepEqual(await find("表情"), unchanged);
  }
  // Different wording, independently verifiable assignment. Check both the
  // pre-inference conflict filter and the evidence written by the Worker.
  const weekly = async () => (await scoped(() => listMemories(w,project))).find((m) => m.title === "周报");
  const firstWeek = await turn("以后周报按自然周统计", projectChat);
  const secondWeek = await turn("以后周报采用自然周统计", projectChat);
  await expire();
  reply = (p) => [{op:"REINFORCE",refs:["S1","S2"],target:target(p,"周报")}];
  assert.equal(await check(), "sent");
  assert.deepEqual(new Set((await weekly()).evidence), new Set([source,firstWeek,secondWeek]));
  const correctionRun = await turn("以后周报改用工作周统计", projectChat);
  await expire();
  reply = (p) => [{op:"UPDATE",refs:["S1"],target:target(p,"周报")}];
  assert.equal(await check(), "sent");
  const corrected = await weekly();
  assert.deepEqual(corrected.evidence, [correctionRun]);
  assert.equal(corrected.canUndo, true);
  await scoped(() => manageMemory(w, corrected.id, {projectId:project, action:"undo", revision:corrected.revision}));
  assert.equal((await weekly()).content, notes[0].content);
  process.env.MEMORY_EXPAND_BATCH = "1";
  for (let i = 0; i < 24; i++) await turn("以后报告" + i + "采用表格");
  await expire();
  reply = ({sources}) => [{ op: "CONFLICT", refs: Object.keys(sources) }];
  const race = await Promise.all(Array.from({length: 10}, check));
  assert.equal(race.filter((r) => r === "sent").length, 1);
  assert.equal(Object.keys(calls.at(-1).sources).length, 24);
  const cost = await admin.query("SELECT reserved_tokens,charged_tokens FROM workbench_usage.ledger WHERE run_type='memory' ORDER BY created_at DESC LIMIT 1");
  assert.deepEqual(cost.rows[0], { reserved_tokens: "10000", charged_tokens: "701" });
  // A weak singleton survives a mixed batch but cannot repeatedly trigger
  // inference while it waits for a second, independent conversation.
  const beforeConflict = calls.length;
  await turn("以后图标用红色");
  await turn("以后图标用蓝色");
  await expire();
  await check();
  assert.equal(calls.length, beforeConflict);
  assert.equal(await find("图标"), undefined);
  await turn("以后背景用白色");
  await turn("以后字体用黑色");
  await expire();
  reply = ({sources}) => Object.entries(sources).map(([id,s]) => s.includes("背景")
    ? {op:"ADD",refs:[id]} : {op:"ADD",refs:[id],title:"模型伪造"});
  assert.equal(await check(),"sent");
  assert.equal((await find("背景")).content,"以后背景用白色");
  assert.equal(await find("字体"),undefined);
  await turn("我平时上衣选纯棉");
  await turn("以后默认用列表输出");
  await expire();
  reply = ({sources}) => Object.entries(sources).map(([id,s]) => s.includes("上衣")
    ? {op:"ADD",refs:[id]} : {op:"IGNORE",refs:[id]});
  assert.equal(await check(), "sent");
  assert.equal(await find("上衣"), undefined);
  assert.equal(await pending(), 1);
  const afterWeak = calls.length;
  await expire();
  await check();
  assert.equal(calls.length, afterWeak);
  await turn("我通常买棉质上衣", weakChat);
  await admin.query("UPDATE memory_pending SET queued=now()-interval '25 hours'");
  await expire();
  reply = () => [{op:"ADD",refs:["S1","S2"]}];
  assert.equal(await check(), "sent");
  assert.equal(await latestOutcome(), "completed");
  assert.equal(await find("上衣"), undefined);
  // Two independently repeated statements share one source reference.
  const weakFirst = await turn("我平时上衣选纯棉");
  const weakSecond = await turn("我平时上衣选纯棉", weakChat);
  await admin.query("UPDATE memory_pending SET queued=now()-interval '25 hours'");
  await expire();
  reply = () => [{op:"ADD",refs:["S1"]}];
  assert.equal(await check(), "sent");
  const cotton = await find("上衣");
  assert.equal(cotton.stage, "active");
  assert.deepEqual(new Set(cotton.evidence), new Set([weakFirst,weakSecond]));
  // Invalid references still settle as failures and trip the model breaker.
  reply = () => [{op:"ADD",refs:["S99"]}];
  for (let i = 0; i < 3; i++) {
    await turn("以后桌面选深色");
    await expire();
    assert.equal(await check(), undefined);
    assert.equal(await latestOutcome(), "failed");
  }
  await admin.query(`UPDATE workbench_usage.ledger SET created_at=now()-interval '14 hours'
    WHERE run_type='memory' AND outcome='failed'`);
  await turn("以后帽子选蓝色");
  await age();
  assert.equal(await check(), "global");
  await expire();
  beforeReply = () => admin.query("UPDATE memory_settings SET semantic=false,version=gen_random_uuid() WHERE workspace_id=$1", [w]);
  reply = () => [{ op: "ADD", refs: ["S1"] }];
  assert.equal(await check(), "sent");
  assert.deepEqual(calls.at(-1).sources, {S1:"以后帽子选蓝色"});
  assert.equal(await find("帽子"), undefined);
  beforeReply = null;
  console.log("W6.5 isolation, matching, evidence, correction, ten workers, expanded billing and revocation passed");
  await turn("以后默认用表格输出");
  await admin.query("UPDATE memory_settings SET organizer=NULL WHERE workspace_id=$1", [w]);
  assert.equal((await admin.query("SELECT FROM memory_pending")).rowCount,0);
  console.log("W6.3 real Worker role, idle threshold, scope, one send across workers, attribution, cooldown and opt-out passed");
} finally {
  await rawDatabase().end();
  await admin.end();
}
