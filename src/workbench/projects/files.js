import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RequestError } from "../request.js";

const component = /^(?!\.{1,2}$)(?!\.git$)[\p{L}\p{N}_. -]{1,120}$/iu;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxText = 256 * 1024;

export function projectPath(path) {
  if (typeof path !== "string" || path.length > 512) throw new RequestError("invalidProjectPath", 400);
  const parts = path.split("/");
  if (parts.length > 24 || parts.some((part) => !component.test(part))) throw new RequestError("invalidProjectPath", 400);
  return parts;
}

export async function inDirectory(root, parts, operation, create = false) {
  let location = root;
  let parent = await open(root, directoryFlags);
  try {
    for (const part of parts) {
      const child = join(process.platform === "linux" ? `/proc/self/fd/${parent.fd}` : location, part);
      if (create) await mkdir(child, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      const next = await open(child, directoryFlags);
      await parent.close();
      parent = next;
      location = join(location, part);
    }
    return await operation(process.platform === "linux" ? `/proc/self/fd/${parent.fd}` : location);
  } finally {
    await parent.close();
  }
}

export const directoryParts = (path = "") => path === "" ? [] : projectPath(path);

export async function projectEntries(root, path) {
  const parts = directoryParts(path);
  return inDirectory(root, parts, async (folder) => {
    const children = await readdir(folder, { withFileTypes: true });
    if (children.length > 4096) throw new RequestError("projectTreeTooLarge", 413);
    return children.filter((entry) => component.test(entry.name) && (entry.isFile() || entry.isDirectory()))
      .map((entry) => ({ name: entry.name, path: [...parts, entry.name].join("/"), directory: entry.isDirectory() }))
      .sort((left, right) => Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name));
  });
}

export async function validateDirectory(root, path) {
  try {
    await inDirectory(root, directoryParts(path), () => {});
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw new RequestError("workDirectoryMissing", 404);
    throw error;
  }
}

export async function readProjectBytes(root, path, limit, preview = true) {
  const parts = projectPath(path);
  const leaf = parts.pop();
  return inDirectory(root, parts, async (parent) => {
    const handle = await open(join(parent, leaf), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) throw new RequestError("fileForbidden", 400);
      if (info.size > limit) throw preview ? new RequestError("fileTooLarge", 413) : new RequestError("fileForbidden", 400);
      const buffer = Buffer.alloc(Math.min(info.size, limit) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > limit) throw preview ? new RequestError("fileTooLarge", 413) : new RequestError("fileForbidden", 400);
      if (offset !== info.size) throw new RequestError("fileForbidden", 400);
      return buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  });
}

export async function readProjectText(root, path, { preview = false } = {}) {
  const bytes = await readProjectBytes(root, path, maxText, preview);
  if (bytes.includes(0)) throw new RequestError("fileForbidden", 400);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export async function writeProjectText(root, path, content) {
  if (typeof content !== "string" || content.includes("\0") || Buffer.byteLength(content) > maxText) {
    throw new RequestError("fileTooLarge", 400);
  }
  const parts = projectPath(path);
  const leaf = parts.pop();
  await inDirectory(root, parts, async (parent) => {
    const target = join(parent, leaf);
    const existing = await lstat(target).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new RequestError("fileForbidden", 400);
    const temporary = join(parent, `.write-${randomUUID()}`);
    try {
      await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
      await rename(temporary, target);
    } finally {
      await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
  }, true);
}

export async function projectFiles(root, strict = false) {
  const entries = [];
  let visited = 0;
  async function visit(parts) {
    const children = await inDirectory(root, parts, (directory) => readdir(directory, { withFileTypes: true }));
    for (const child of children) {
      if (++visited > 4096 || parts.length >= 24) throw new RequestError("projectTreeTooLarge", 413);
      if (!component.test(child.name) || (!child.isFile() && !child.isDirectory())) {
        if (strict) throw new RequestError("fileForbidden", 400);
        continue;
      }
      const path = [...parts, child.name];
      if (child.isDirectory()) await visit(path);
      else {
        if (strict && (await lstat(join(root, ...path))).nlink !== 1) throw new RequestError("fileForbidden", 400);
        entries.push(path.join("/"));
      }
    }
  }
  await visit([]);
  return entries.sort();
}
