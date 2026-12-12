import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inDirectory, projectPath, readProjectBytes } from "../projects/files.js";
import { RequestError, uuid } from "../request.js";
import { maxChatImageBytes } from "./image-limits.js";

export const imageHash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const dataRoot = () => resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");

function objectKey(workspace, sha256) {
  if (!uuid.test(workspace) || !/^[a-f0-9]{64}$/.test(sha256)) throw new RequestError("notFound", 404);
  return `chat-images/${workspace}/${sha256}`;
}

export async function originalBytes(workspace, { sha256, byte_size }) {
  const bytes = await readProjectBytes(dataRoot(), objectKey(workspace, sha256), maxChatImageBytes);
  if (bytes.length !== byte_size || imageHash(bytes) !== sha256) throw new RequestError("unavailable", 503);
  return bytes;
}

function uploadName(name, mimeType, suffix, directory) {
  const extension = mimeType === "image/png" ? ".png" : /\.jpeg$/i.test(name) ? ".jpeg" : ".jpg";
  const stem = name.replace(/\.(png|jpe?g)$/i, "").replace(/[^\p{L}\p{N}_. -]/gu, "_").replace(/^[. ]+| +$/g, "") || "image";
  let base = "";
  for (const c of stem) {
    const leaf = base + c + suffix + extension;
    if (leaf.length > 120 || Buffer.byteLength(leaf) > 255 || directory.length + leaf.length + 1 > 512) break;
    base += c;
  }
  if (!base) throw new RequestError("invalidProjectPath", 400);
  return base + suffix + extension;
}

async function matches(root, path, image) {
  try {
    const parts = projectPath(path);
    const name = parts.pop();
    const info = await inDirectory(root, parts, (folder) => lstat(join(folder, name)));
    if (!info.isFile() || info.nlink !== 1 || info.size !== image.bytes.length) return false;
    return imageHash(await readProjectBytes(root, path, maxChatImageBytes)) === image.sha256;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (["ENOTDIR", "ELOOP"].includes(error.code)) throw new RequestError("fileForbidden", 400);
    throw error;
  }
}

// Plan the whole message under the workspace lock before writing or creating a Git checkout.
export async function planImageFiles(workspace, root, date, images) {
  const pending = new Map();
  const directory = "uploads/" + date;
  const records = [];
  let growth = 0;
  async function reserve(base, path, image, original) {
    const key = join(base, path);
    if (pending.has(key)) return pending.get(key).image.sha256 === image.sha256;
    const exists = await matches(base, path, image);
    if (exists !== null) return exists;
    pending.set(key, { path, original, image });
    growth += image.bytes.length;
    return true;
  }

  for (const image of images) {
    image.sha256 = imageHash(image.bytes);
    if (!await reserve(dataRoot(), objectKey(workspace, image.sha256), image, true)) {
      throw new RequestError("unavailable", 503);
    }
    if (!image.path) {
      for (const suffix of ["", "-" + image.sha256.slice(0, 12), "-" + image.sha256]) {
        const path = directory + "/" + uploadName(image.name, image.mimeType, suffix, directory);
        projectPath(path);
        if (await reserve(root, path, image, false)) {
          image.path = path;
          break;
        }
      }
      if (!image.path) throw new RequestError("workspaceFileConflict", 409);
    }
    records.push(image);
  }
  return { records, growth, pending, workspace };
}

// Publish complete files without replacing an existing entry. A visible file has its
// own inode so sandbox edits cannot mutate a history object, even on non-CoW volumes.
export async function publishImageFiles(plan, root, operation) {
  const created = [];
  try {
    for (const { path, original, image } of plan.pending.values()) {
      const base = original ? dataRoot() : root;
      const parts = projectPath(path);
      const leaf = parts.pop();
      await inDirectory(base, parts, async (folder) => {
        const temp = join(folder, ".image-" + randomUUID());
        try {
          if (original) {
            const handle = await open(temp, "wx", 0o600);
            try { await handle.writeFile(image.bytes); await handle.sync(); }
            finally { await handle.close(); }
          } else {
            await copyFile(join(dataRoot(), objectKey(plan.workspace, image.sha256)), temp,
              constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          }
          const stat = await lstat(temp);
          await link(temp, join(folder, leaf));
          created.push({ base, parts, leaf, stat });
        } finally {
          await unlink(temp).catch((error) => { if (error.code !== "ENOENT") throw error; });
        }
      }, true);
      if (!await matches(base, path, image)) throw new RequestError("unavailable", 503);
    }
    return await operation(plan.records);
  } catch (error) {
    // Roll back only files created by this operation, before releasing the database locks.
    for (const { base, parts, leaf, stat } of created.reverse()) {
      await inDirectory(base, parts, async (folder) => {
        const current = await lstat(join(folder, leaf));
        if (current.ino === stat.ino && current.dev === stat.dev) await unlink(join(folder, leaf));
      }).catch((failure) => console.error("Image cleanup failed", failure.code));
    }
    if (["ELOOP", "ENOTDIR", "EEXIST"].includes(error.code)) throw new RequestError("fileForbidden", 400);
    throw error;
  }
}
