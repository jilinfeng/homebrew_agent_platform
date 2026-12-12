import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import sharp from "sharp";
import { migrateImageFiles } from "../src/database/migrate-image-files.js";
import { originalBytes } from "../src/workbench/chat/image-files.js";

// Exercise the actual 0.5.0 schema on the suite's disposable database. Roll
// back the fixture (including DDL) before the HTTP tests start.
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.equal(process.env.PGDATABASE, "p5_ci");
const client = new pg.Client();
const workspace = randomUUID(), project = randomUUID();
const data = process.env.P1_DATA_DIR;
const sql = (file) => readFile(new URL("../src/database/migrations/" + file, import.meta.url), "utf8");
const canvas = sharp({ create: { width: 64, height: 64, channels: 3, background: "#98acbc" } });
const jpeg = await canvas.jpeg().toBuffer();
const png = await canvas.png().toBuffer();
const projectRoot = join(data, "projects", workspace, project, "files");
await mkdir(projectRoot, { recursive: true });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("CREATE SCHEMA image_fixture; ALTER TABLE public.p1_chat_images SET SCHEMA image_fixture");
  await client.query(await sql("chat-images.sql"));
  await client.query(`INSERT INTO p1_workspaces(id,user_id) SELECT $1,id FROM "user" WHERE email='owner-a@example.test'`, [workspace]);
  await client.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES ($1,$2,'house')", [project, workspace]);
  const sessions = [randomUUID(), randomUUID()];
  for (const [index, chat] of sessions.entries()) {
    await client.query(`INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES ($1,$2,'Image',$3)`,
      [chat, workspace, index ? project : null]);
    for (const bytes of index ? [jpeg] : [jpeg, png]) {
      const run = randomUUID();
      await client.query(`INSERT INTO p1_runs(id,session_id,workspace_id,model,locale,prompt,status,created_at)
        VALUES ($1,$2,$3,'deepseek','zh-CN','','completed','2026-12-11T18:00:00Z')`, [run, chat, workspace]);
      await client.query(`INSERT INTO p1_chat_images(run_id,workspace_id,position,name,mime_type,bytes)
        VALUES ($1,$2,1,$3,$4,$5)`, [run, workspace, bytes === jpeg ? "123.jpg" : "image.png",
        bytes === jpeg ? "image/jpeg" : "image/png", bytes]);
    }
  }
  // Recreate the pre-upgrade directory columns alongside legacy image data.
  await client.query(`ALTER TABLE p1_runs RENAME COLUMN legacy_link_base TO work_dir;
    ALTER TABLE p2_tasks ADD COLUMN work_dir text NOT NULL DEFAULT '';
    ALTER TABLE p2_runs ADD COLUMN work_dir text NOT NULL DEFAULT ''`);
  await client.query("UPDATE p1_runs SET work_dir='design',status='running' WHERE session_id=$1", [sessions[1]]);
  const migration = await sql("project-root.sql");
  await client.query("SAVEPOINT pending");
  await assert.rejects(client.query(migration), /Finish or cancel pending runs/);
  await client.query("ROLLBACK TO pending");
  await client.query("UPDATE p1_runs SET status='completed' WHERE session_id=$1", [sessions[1]]);
  for (const folder of ["design", ""]) {
    await client.query(`INSERT INTO p2_tasks(id,workspace_id,title,topic,model,kind,timezone,cron,project_id,work_dir)
      VALUES ($1,$2,$3,'legacy','qwen','cron','Asia/Shanghai','0 8 * * *',$4,$5)`,
      [randomUUID(), workspace, folder || "root", project, folder]);
  }
  await client.query(migration);
  assert.equal((await client.query("SELECT legacy_link_base FROM p1_runs WHERE session_id=$1", [sessions[1]])).rows[0].legacy_link_base, "design");
  const tasks = await client.query("SELECT title,status FROM p2_tasks WHERE workspace_id=$1 ORDER BY title", [workspace]);
  assert.deepEqual(tasks.rows, [{ title: "design", status: "paused" }, { title: "root", status: "active" }]);
  console.log("Project upgrade verified pending-run guard, historical link base and scoped schedule pause");
  await client.query("SAVEPOINT before_export");
  assert.equal(await migrateImageFiles(client), 3);
  await client.query("ROLLBACK TO before_export");
  assert.equal(await migrateImageFiles(client), 3);
  await client.query(await sql("chat-image-files.sql"));
  const { rows } = await client.query("SELECT * FROM p1_chat_images WHERE workspace_id=$1", [workspace]);
  assert.equal(rows.length, 3);
  assert.equal((await readdir(join(data, "chat-images", workspace))).length, 2);
  for (const row of rows) {
    assert.equal(Object.hasOwn(row, "bytes"), false);
    assert.equal(row.file_path, "uploads/2026-12-12/" + row.name);
    const root = row.file_scope === "project" ? projectRoot : join(data, "files", workspace);
    const expected = row.name === "123.jpg" ? jpeg : png;
    assert.deepEqual(await readFile(join(root, row.file_path)), expected);
    assert.deepEqual(await originalBytes(workspace, row), expected);
  }
  assert.equal(rows.filter((row) => row.file_scope === "project").length, 1);
  console.log("W5 upgrade verified 3 legacy attachments, 2 original objects, workspace/project paths and retry");
} finally {
  await client.query("ROLLBACK");
  await client.end();
}
