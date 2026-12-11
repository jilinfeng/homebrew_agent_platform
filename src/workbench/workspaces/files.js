import { allowGrowth, lockStorage } from "../../resources/storage.js";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import Type from "typebox";
import { RequestError, uuid } from "../request.js";
import { database, transaction } from "../../database/client.js";

export const maxFileBytes = 65536;
const fileNamePattern = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,115}\.(?:txt|md|csv|json)$/iu;
export const validFileName = (name) => typeof name === "string" && fileNamePattern.test(name);
const root = () => resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");

export class InvalidFile extends Error {}

export async function fileDirectory(workspaceId) {
  if (!uuid.test(workspaceId)) throw new InvalidFile("fileForbidden");
  const base = root();
  await mkdir(base, { recursive: true, mode: 0o700 });
  let verified = await realpath(base);
  for (const part of ["files", workspaceId]) {
    const path = join(/* turbopackIgnore: true */ verified, part);
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await realpath(/* turbopackIgnore: true */ path) !== path || !(await lstat(path)).isDirectory()) {
      throw new InvalidFile("fileForbidden");
    }
    verified = path;
  }
  return verified;
}

async function filePath(workspaceId, name) {
  if (!validFileName(name)) throw new InvalidFile("fileForbidden");
  return join(await fileDirectory(workspaceId), name);
}

export async function listFiles(workspaceId) {
  const entries = await readdir(/* turbopackIgnore: true */ await fileDirectory(workspaceId), { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && validFileName(entry.name)).map(({ name }) => name).sort();
}

const revision = (stat) => stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(":") : null;

export async function workspaceFileSnapshot(workspaceId, name) {
  const path = await filePath(workspaceId, name);
  // NONBLOCK prevents a malicious FIFO from blocking the worker. NOFOLLOW rejects a symlink at open time.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > maxFileBytes) throw new InvalidFile("fileForbidden");
    const bytes = Buffer.alloc(maxFileBytes + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > maxFileBytes) throw new InvalidFile("fileTooLarge");
    try {
      return { content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead)),
        version: revision(stat) };
    } catch {
      throw new InvalidFile("fileForbidden");
    }
  } finally {
    await handle.close();
  }
}

export async function readWorkspaceFile(workspaceId, name) {
  return (await workspaceFileSnapshot(workspaceId, name)).content.replace(/^\uFEFF/, "");
}

export async function writeWorkspaceFile(workspaceId, name, content, expectedVersion, limit = null) {
  if (typeof content !== "string" || Buffer.byteLength(content) > maxFileBytes) throw new InvalidFile("fileTooLarge");
  const path = await filePath(workspaceId, name);
  const existing = await lstat(path, { bigint: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && (!existing.isFile() || existing.nlink !== 1n)) throw new InvalidFile("fileForbidden");
  if (expectedVersion !== undefined && revision(existing) !== expectedVersion) {
    throw new RequestError("workspaceFileConflict", 409);
  }

  await allowGrowth(workspaceId, limit, Buffer.byteLength(content) - Number(existing?.size ?? 0));
  const temporary = join(await fileDirectory(workspaceId), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
    return revision(await lstat(path, { bigint: true }));
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function saveWorkspaceFile(workspaceId, name, content, { expectedVersion, client = database(), authorize } = {}) {
  if (!validFileName(name)) throw new InvalidFile("fileForbidden");
  return transaction(client, async (connection) => {
    await connection.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5159))", [`${workspaceId}/${name}`]);
    await authorize?.(connection);
    const limit = await lockStorage(connection, workspaceId);
    return writeWorkspaceFile(workspaceId, name, content, expectedVersion, limit);
  });
}

export function workspaceTools(workspaceId, save = saveWorkspaceFile) {
  const name = Type.String({ maxLength: 120 });
  return [
    {
      name: "list_workspace_files",
      label: "Workspace files",
      description: "List text files available in the current workspace.",
      parameters: Type.Object({}),
      async execute() {
        const files = await listFiles(workspaceId);
        return { content: [{ type: "text", text: JSON.stringify(files) }] };
      },
    },
    {
      name: "read_workspace_file",
      label: "Read workspace file",
      description: "Read a text file by its exact name in the current workspace.",
      parameters: Type.Object({ name }),
      async execute(_id, args) {
        const text = await readWorkspaceFile(workspaceId, args.name);
        return { content: [{ type: "text", text }] };
      },
    },
    {
      name: "write_workspace_file",
      label: "Write workspace file",
      description: "Request approval to save text to the current workspace. Use only when the user explicitly asks to create or update a workspace file.",
      parameters: Type.Object({ name, content: Type.String({ maxLength: maxFileBytes }) }),
      async execute(_id, args) {
        await save(workspaceId, args.name, args.content);
        return { content: [{ type: "text", text: args.name }] };
      },
    },
  ];
}
