import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, entryName, memoryDirectory, memoryDocument, migrateMemories, readMemoryFile } from "../src/capabilities/memory-files.js";
import { searchMemories, validateMemory } from "../src/capabilities/memory.js";

test("memory migration is repeatable, round-trips Markdown and rejects linked or changed files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "w6-store-"));
  const savedRoot = process.env.P1_DATA_DIR;
  process.env.P1_DATA_DIR = root;
  t.after(async () => {
    if (savedRoot === undefined) delete process.env.P1_DATA_DIR;
    else process.env.P1_DATA_DIR = savedRoot;
    await rm(root, { recursive: true, force: true });
  });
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
