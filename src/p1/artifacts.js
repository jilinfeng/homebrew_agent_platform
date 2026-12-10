import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import Type from "typebox";
import { RequestError } from "./chats.js";
import { database } from "./database.js";
import { checkCSV, checkStaticHTML, csvPreview, htmlPreviewPolicy } from "./artifact-preview.js";

const maxBytes = 256 * 1024;
const maxFiles = 8;
const namePattern = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,114}\.(html|csv|md)$/iu;

function directory({ workspace_id, run_id }) {
  const root = process.env.P1_ARTIFACT_DIR || join(process.env.P1_DATA_DIR || ".p1-data", "artifacts");
  return resolve(/* turbopackIgnore: true */ root, workspace_id, run_id);
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function artifactTool(staged, signal) {
  return {
    name: "publish_artifact",
    label: "Deliver a file",
    description: "Deliver a complete .html, .csv or .md file in the final reply when the user asks for a file, report or downloadable output. HTML is a single static document with no scripts or external resources. Pass the file contents directly. The workbench provides preview and download links when the reply completes.",
    parameters: Type.Object({ name: Type.String({ maxLength: 120 }), content: Type.String({ maxLength: maxBytes }) }),
    async execute(_toolCallId, { name, content }) {
      signal.throwIfAborted();
      const format = namePattern.exec(name)?.[1].toLowerCase();
      if (!format) throw new Error("Use a simple file name ending in .html, .csv or .md.");
      const bytes = Buffer.from(content, "utf8");
      if (!bytes.length || bytes.length > maxBytes || content.includes("\0")) throw new Error("Use nonempty UTF-8 text up to 256 KiB per file.");
      const existing = staged.get(name);
      if (!existing && staged.size >= maxFiles) throw new Error("Deliver up to eight files per reply.");
      if (format === "html") checkStaticHTML(content);
      if (format === "csv") checkCSV(content);
      staged.set(name, { id: existing?.id ?? randomUUID(), name, format, size: bytes.length, sha256: digest(bytes), bytes });
      return { content: [{ type: "text", text: `${name} is ready to attach to this reply. The workbench adds its download link.` }] };
    },
  };
}

export async function commitArtifacts(client, run, staged) {
  if (!staged.size) return [];
  const folder = directory({ workspace_id: run.workspace_id, run_id: run.id });
  await mkdir(/* turbopackIgnore: true */ folder, { recursive: true, mode: 0o700 });
  const artifacts = [];
  for (const { bytes, sha256, ...artifact } of staged.values()) {
    const path = join(/* turbopackIgnore: true */ folder, artifact.id);
    const temporary = `${path}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await client.query(`
      INSERT INTO artifacts (id, workspace_id, session_id, run_id, name, format, size, sha256, position)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [artifact.id, run.workspace_id, run.session_id, run.id, artifact.name, artifact.format, artifact.size, sha256, artifacts.length]);
    artifacts.push(artifact);
  }
  const handle = await open(/* turbopackIgnore: true */ folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  return artifacts;
}

export function clearInterruptedArtifacts(run) {
  return rm(/* turbopackIgnore: true */ directory({ workspace_id: run.workspace_id, run_id: run.id }), { recursive: true, force: true });
}

export async function getArtifact(workspaceId, id) {
  const { rows: [artifact] } = await database().query(`
    SELECT a.id, a.workspace_id, a.run_id, a.name, a.format, a.size, a.sha256
    FROM artifacts a JOIN p1_runs r ON r.id = a.run_id
    WHERE a.id = $1 AND a.workspace_id = $2 AND r.status = 'completed'
  `, [id, workspaceId]);
  if (!artifact) throw new RequestError("notFound", 404);
  return artifact;
}

async function readArtifact(artifact) {
  const path = join(/* turbopackIgnore: true */ directory(artifact), artifact.id);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== artifact.size) throw new Error("Artifact size or file type mismatch");
    const bytes = await file.readFile();
    if (digest(bytes) !== artifact.sha256) throw new Error("Artifact checksum mismatch");
    return bytes;
  } finally {
    await file.close();
  }
}

export async function artifactResponse(artifact, action) {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (action === "download") {
    headers["Content-Type"] = "application/octet-stream";
    headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name)}`;
    if (process.env.P1_ARTIFACT_ACCEL === "1") {
      headers["X-Accel-Redirect"] = `/_internal/artifacts/${artifact.workspace_id}/${artifact.run_id}/${artifact.id}`;
      return new Response(null, { headers });
    }
    return new Response(await readArtifact(artifact), { headers });
  }
  const content = (await readArtifact(artifact)).toString("utf8");
  if (artifact.format === "html") {
    headers["Content-Type"] = "text/html; charset=utf-8";
    headers["Content-Security-Policy"] = htmlPreviewPolicy;
    headers["Referrer-Policy"] = "no-referrer";
    return new Response(content, { headers });
  }
  const preview = artifact.format === "csv" ? csvPreview(content) : { content };
  return Response.json(preview, { headers });
}
