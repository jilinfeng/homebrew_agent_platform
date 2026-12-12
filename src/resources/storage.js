import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkGrowth, resourcePolicy } from "./limits.js";

export async function fileSize(path) {
  const info = await lstat(/* turbopackIgnore: true */ path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  return info?.isFile() ? info.size : 0;
}

export async function storedBytes(path) {
  const info = await lstat(/* turbopackIgnore: true */ path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isFile()) return info.size;
  if (!info?.isDirectory()) return 0;
  let bytes = 0;
  for (const name of await readdir(/* turbopackIgnore: true */ path)) {
    if (name !== ".git") bytes += await storedBytes(join(path, name));
  }
  return bytes;
}

export async function workspaceStorage(workspace, images = 0) {
  const data = resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");
  const artifacts = resolve(/* turbopackIgnore: true */ process.env.P1_ARTIFACT_DIR || join(data, "artifacts"));
  const [files, projects, published] = await Promise.all([
    storedBytes(join(data, "files", workspace)), storedBytes(join(data, "projects", workspace)),
    storedBytes(join(artifacts, workspace)),
  ]);
  return { files, projects, artifacts: published, images, bytes: files + projects + published + images };
}

// Keep the lock through promotion on the shared volumes. Stat the volumes for
// existing files and interrupted writes, including files that predate the quota.
export async function lockStorage(client, workspace) {
  await client.query("SELECT pg_advisory_xact_lock_shared(421809)");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [workspace]);
  const { storageBytes } = await resourcePolicy(client);
  if (storageBytes == null) return null;
  // The workspace lock serializes both database attachments and writes on the shared volumes.
  const { rows: [{ bytes }] } = await client.query(`
    SELECT coalesce(sum(byte_size), 0) AS bytes FROM p1_chat_images WHERE workspace_id=$1`, [workspace]);
  return Math.max(0, storageBytes - Number(bytes));
}

export async function allowGrowth(workspace, limit, delta) {
  if (limit != null && delta > 0) checkGrowth((await workspaceStorage(workspace)).bytes, delta, limit);
}
