import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { RequestError, uuid } from "../workbench/request.js";

export const digest = (data) => createHash("sha256").update(data).digest("hex");
export const entryName = ({ id, revision }) => `${id}.${revision}.md`;

export async function memoryDirectory(workspace, project) {
  if (!uuid.test(workspace) || (project !== null && !uuid.test(project))) throw new RequestError("invalidMemory", 400);
  const root = resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");
  await mkdir(root, { recursive: true, mode: 0o700 });
  let dir = await realpath(root);
  const parts = project ? ["projects", workspace, project, "memory"] : ["memories", workspace];
  for (const part of [...parts, "entries"]) {
    dir = join(dir, part);
    await mkdir(dir, { mode: 0o700 }).catch((e) => { if (e.code !== "EEXIST") throw e; });
    if (!(await lstat(dir)).isDirectory()) throw new RequestError("fileForbidden", 400);
  }
  const rootDir = resolve(dir, "..");
  const archive = join(rootDir, "archive");
  await mkdir(archive, { mode: 0o700 }).catch((e) => { if (e.code !== "EEXIST") throw e; });
  if (!(await lstat(archive)).isDirectory()) throw new RequestError("fileForbidden", 400);
  return rootDir;
}

export function memoryDocument({ id, revision, kind, title, content, locked, summary }) {
  // Scalar-only front matter. No executable tags, anchors or user-supplied keys.
  const fields = { id, revision, kind, title, locked, summary };
  const header = Object.entries(fields).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n");
  return `---\n${header}\n---\n\n${content}\n`;
}

export const memoryFolder = (item) => item.stage === "archived" ? "archive" : "entries";

export async function readMemoryFile(dir, row) {
  const file = await open(join(dir, memoryFolder(row), entryName(row)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 24576) throw new Error("Invalid memory file");
    const raw = await file.readFile("utf8");
    if (digest(raw) !== row.hash) throw new RequestError("memoryConflict", 409);
    const end = raw.indexOf("\n---\n\n");
    const fields = Object.fromEntries(raw.slice(4, end).split("\n").map((line) => {
      const n = line.indexOf(": ");
      return [line.slice(0, n), JSON.parse(line.slice(n + 2))];
    }));
    return { ...fields, ...row, content: raw.slice(end + 6, -1) };
  } finally { await file.close(); }
}

export function memoryIndex(items) {
  const lines = items.filter((m) => m.stage !== "archived" && !m.expired).map((item) => {
    const label = item.title.replace(/[\[\]<>\\\r\n]/g, " ");
    return `- [${label}](entries/${entryName(item)})`;
  });
  return ["# Memory", "", ...lines, ""].join("\n");
}

export async function publishFile(dir, name, text) {
  const temp = join(dir, `.${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(text); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, join(dir, name));
    const folder = await open(dir, "r");
    try { await folder.sync(); } finally { await folder.close(); }
  } finally { await unlink(temp).catch((err) => { if (err.code !== "ENOENT") throw err; }); }
}

// Only committed database pointers are authoritative. Run under the workspace
// lock after commit, never delete the old file before a transaction commits.
export async function reconcileFiles(dir, items) {
  await publishFile(dir, "MEMORY.md", memoryIndex(items));
  for (const folder of ["entries", "archive"]) {
    const keep = new Set(items.filter((m) => memoryFolder(m) === folder).map(entryName));
    if (folder === "entries") {
      for (const item of items) if (item.previousHash) keep.add(entryName({ ...item, revision: item.revision - 1 }));
    }
    for (const name of await readdir(join(dir, folder))) {
      if (!keep.has(name) && /^[0-9a-f-]{36}\.\d+\.md$/.test(name)) await unlink(join(dir, folder, name));
    }
  }
}

export async function migrateMemories(client) {
  await client.query("ALTER TABLE p3_memories ADD COLUMN hash text");
  const { rows } = await client.query("SELECT * FROM p3_memories ORDER BY workspace_id, updated_at DESC");
  for (const workspace of new Set(rows.map((r) => r.workspace_id))) {
    const dir = await memoryDirectory(workspace, null);
    const items = [];
    for (const row of rows.filter((r) => r.workspace_id === workspace)) {
      const item = { ...row, revision: 1, locked: true, summary: "" };
      const raw = memoryDocument(item);
      await publishFile(join(dir, "entries"), entryName(item), raw);
      item.hash = digest(raw);
      const saved = await readMemoryFile(dir, item);
      if (saved.content !== row.content) throw new Error("Memory migration mismatch");
      await client.query("UPDATE p3_memories SET hash=$1 WHERE id=$2", [item.hash, item.id]);
      items.push(saved);
    }
    await reconcileFiles(dir, items);
  }
}
