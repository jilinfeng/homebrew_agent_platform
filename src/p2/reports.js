import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { database } from "../p1/database.js";
import { RequestError, uuid } from "../p1/chats.js";
import { fileDirectory } from "../p1/files.js";

export function reportDigest(markdown) {
  return createHash("sha256").update(markdown).digest("hex");
}

async function reportPath(workspaceId, runId) {
  if (!uuid.test(runId)) throw new RequestError("notFound", 404);
  const directory = join(/* turbopackIgnore: true */ await fileDirectory(workspaceId), "reports");
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (await realpath(/* turbopackIgnore: true */ directory) !== directory) {
    throw new RequestError("fileForbidden", 400);
  }
  return join(/* turbopackIgnore: true */ directory, `${runId}.md`);
}

async function readReport(path) {
  const file = await open(/* turbopackIgnore: true */ path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 262144) throw new RequestError("fileForbidden", 400);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function publishReport(workspaceId, runId, markdown, digest) {
  if (reportDigest(markdown) !== digest) throw new Error("Briefing payload does not match its digest");
  const path = await reportPath(workspaceId, runId);
  const existing = await readReport(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing !== undefined) {
    if (reportDigest(existing) !== digest) throw new Error("Published briefing content does not match its digest");
    return;
  }

  // The database has already committed an immutable payload for this run.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(markdown);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function downloadReport(workspaceId, runId) {
  const { rows: [run] } = await database().query(`
    SELECT report_sha256 FROM p2_runs WHERE id = $1 AND workspace_id = $2 AND status = 'completed'
  `, [runId, workspaceId]);
  if (!run) throw new RequestError("notFound", 404);
  const markdown = await readReport(await reportPath(workspaceId, runId));
  if (reportDigest(markdown) !== run.report_sha256) throw new Error("Briefing checksum mismatch");
  return markdown;
}
