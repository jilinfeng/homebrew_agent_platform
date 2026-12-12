import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, entryName, memoryDirectory, memoryDocument, migrateMemories, readMemoryFile } from "../src/capabilities/memory-files.js";
import { searchMemories, validateMemory } from "../src/capabilities/memory.js";
import { rawDatabase, withDatabaseScope } from "../src/database/client.js";
import { runCapabilities } from "../src/capabilities/run-capabilities.js";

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
  t.mock.method(rawDatabase(), "connect", async () => ({
    release() {},
    async query(sql, params) {
      if (sql.includes("FROM p5_projects")) return { rowCount: rows.has(params[1]) ? 1 : 0 };
      if (sql.includes("FROM p3_memories")) return { rows: [rows.get(params[1])] };
      return {};
    },
  }));
  const prompt = (projectId) => withDatabaseScope({ workspaceId: workspace }, async () =>
    (await runCapabilities(workspace, "周报", null, undefined, {}, projectId)).prompt);
  const scoped = await prompt(project);
  assert.match(scoped, /甲项目/);
  assert.match(scoped, /个人偏好/);
  assert.doesNotMatch(scoped, /乙项目/);
  const personal = await prompt();
  assert.match(personal, /个人偏好/);
  assert.doesNotMatch(personal, /甲项目|乙项目/);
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
