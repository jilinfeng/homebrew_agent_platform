import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, entryName, memoryDirectory, memoryDocument, migrateMemories, readMemoryFile } from "../src/capabilities/memory-files.js";
import { searchMemories, validateMemory } from "../src/capabilities/memory.js";
import { rawDatabase, withDatabaseScope } from "../src/database/client.js";
import { prepareMemory } from "../src/capabilities/memory-runtime.js";
import { memoryEndpoint } from "../src/capabilities/memory-settings.js";
import { activeTools } from "../src/usage/memory.js";

async function temporaryMemoryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "w6-store-"));
  const savedRoot = process.env.P1_DATA_DIR;
  process.env.P1_DATA_DIR = root;
  t.after(async () => {
    if (savedRoot === undefined) delete process.env.P1_DATA_DIR;
    else process.env.P1_DATA_DIR = savedRoot;
    await rm(root, { recursive: true, force: true });
  });
}

test("chat prompt recalls personal and current project memories only", async (t) => {
  await temporaryMemoryRoot(t);
  const workspace = randomUUID();
  const project = randomUUID();
  const other = randomUUID();
  const rows = new Map();
  for (const [projectId, content] of [[null, "个人偏好"], [project, "甲项目"], [other, "乙项目"]]) {
    const item = { id: randomUUID(), revision: 1, kind: "fact", title: "周报", locked: true, summary: "", content };
    const dir = await memoryDirectory(workspace, projectId);
    const raw = memoryDocument(item);
    await writeFile(join(dir, "entries", entryName(item)), raw);
    rows.set(projectId, { id: item.id, revision: 1, hash: digest(raw), projectId });
  }
  const settings = { enabled: true, excluded: [], version: randomUUID(), endpoints: { qwen: memoryEndpoint("qwen") } };
  t.mock.method(rawDatabase(), "connect", async () => ({
    release() {},
    async query(sql, params) {
      if (sql.includes("FROM memory_settings")) return { rows: [settings] };
      if (sql.includes("FROM p5_projects")) return { rowCount: rows.has(params[1]) ? 1 : 0 };
      if (sql.includes("SELECT id,revision FROM p3_memories")) return { rows: [rows.get(null), rows.get(params[1])] };
      if (sql.includes("FROM p3_memories")) return { rows: [rows.get(params[1])] };
      return {};
    },
  }));
  const load = (project_id, writable, topic = "周报", checkpoint) => withDatabaseScope({ workspaceId: workspace }, () =>
    prepareMemory({ workspace_id: workspace, project_id, model: "qwen" }, topic, writable, checkpoint));
  const prompt = async (projectId = null) => {
    const memory = await load(projectId, true);
    const profile = {};
    memory.bind(profile);
    return (await profile.prepareContext({}, { contextWindow: 16384 })).systemPrompt;
  };
  const scoped = await prompt(project);
  assert.match(scoped, /甲项目/);
  assert.match(scoped, /个人偏好/);
  assert.doesNotMatch(scoped, /乙项目/);
  const personal = await prompt();
  assert.match(personal, /个人偏好/);
  assert.doesNotMatch(personal, /甲项目|乙项目/);
  const automation = await load(project, false);
  assert.deepEqual(automation.tools.map((t) => t.name), ["memory_search", "memory_read"]);
  assert.deepEqual(Object.keys(automation.files.project), [rows.get(project).id]);
  assert.deepEqual(Object.keys(automation.files.personal), [rows.get(null).id]);
  const override = await load(project, true, "这次周报改成周一");
  assert.deepEqual(override.tools.map((t) => t.name), ["memory_search", "memory_read"]);
  assert.deepEqual(override.files.project, {});
  const invoke = async (memory, name, args) => withDatabaseScope({ workspaceId: workspace }, async () => {
    const result = await memory.tools.find((t) => t.name === name).execute("test", args);
    return JSON.parse(result.content[0].text);
  });
  for (const [topic, managing] of [["周报", false], ['"memory_search","memory_read"', false],
    ["查看周报记忆", true], ["Search my memories", true]]) {
    const memory = await load(project, true, topic);
    for (let i = 0; i < 3; i++) {
      const search = await invoke(memory, "memory_search", { query: "周报" });
      assert.equal(Array.isArray(search), managing || i === 0);
      const read = await invoke(memory, "memory_read", { scope: "project", id: rows.get(project).id });
      assert.equal(read.content, managing || i < 2 ? "甲项目" : undefined);
    }
    const profile = {};
    memory.bind(profile);
    const request = { tools: [memory.tools[0]], messages: [{ role: "system", toolsAdded: memory.tools.slice(1) }] };
    const prepared = await profile.prepareContext(request, { contextWindow: 16384, input: ["text"] });
    assert.deepEqual(activeTools(prepared).map((t) => t.name), managing
      ? ["memory_search", "memory_read", "memory_edit"] : ["memory_edit"]);
    assert.equal(activeTools(request).length, 3);
    const resumed = await load(project, true, topic, memory.checkpoint());
    assert.equal(Array.isArray(await invoke(resumed, "memory_search", { query: "周报" })), managing);
    const resumedRead = await invoke(resumed, "memory_read", { scope: "project", id: rows.get(project).id });
    assert.equal(resumedRead.content, managing ? "甲项目" : undefined);
  }
  settings.excluded = [project];
  assert.deepEqual((await load(project, true)).tools, []);
  settings.enabled = false;
  assert.equal((await load(null, true)).files, undefined);
});

test("memory migration is repeatable, round-trips Markdown and rejects linked or changed files", async (t) => {
  await temporaryMemoryRoot(t);
  const row = { id: randomUUID(), workspace_id: randomUUID(), kind: "fact", title: "标题\n---", content: "# 月报\n\n---\n\n**自然月**" };
  const client = { query: async () => ({ rows: [row] }) };
  await migrateMemories(client);
  await migrateMemories(client);
  const dir = await memoryDirectory(row.workspace_id, null);
  const item = { ...row, revision: 1, locked: true, summary: "" };
  const name = entryName(item);
  const hash = digest(memoryDocument(item));
  const file = join(dir, "entries", name);
  assert.match(await readFile(join(dir, "MEMORY.md"), "utf8"), new RegExp(name));
  const loaded = await readMemoryFile(dir, { id: row.id, revision: 1, hash });
  assert.equal(loaded.title, row.title);
  assert.equal(loaded.content, row.content);
  await writeFile(file, "changed");
  await assert.rejects(readMemoryFile(dir, { ...item, hash }), /memoryConflict/);
  const project = randomUUID();
  const projectDir = await memoryDirectory(row.workspace_id, project);
  assert.ok(projectDir.endsWith(`/projects/${row.workspace_id}/${project}/memory`));
  await symlink(file, join(projectDir, "entries", name));
  await assert.rejects(readMemoryFile(projectDir, { ...item, hash }), { code: "ELOOP" });
  await assert.rejects(memoryDirectory(row.workspace_id, "../"), /invalidMemory/);
});

test("memory validation bounds UTF-8 bytes and matches Chinese phrases and English words", () => {
  const valid = validateMemory({ kind: "decision", title: "统计口径", content: "Sales 周报按自然周" });
  assert.ok(valid.locked);
  assert.throws(() => validateMemory({ ...valid, content: "周".repeat(6000) }), /invalidMemory/);
  for (const term of ["周报", "按自然周", "sales", "口径"]) assert.deepEqual(searchMemories([valid], term), [valid]);
  assert.deepEqual(searchMemories([valid], "月度"), []);
});
