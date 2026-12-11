import { allowGrowth, fileSize, lockStorage } from "../../resources/storage.js";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import Type from "typebox";
import { RequestError } from "../request.js";
import { database } from "../../database/client.js";
import { budgetLimitErrors } from "../../usage/limits.js";
import { checkCSV, checkStaticHTML, csvPreview, htmlPreviewPolicy } from "./preview.js";

const maxBytes = 256 * 1024;
const maxFiles = 8;
const namePattern = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,114}\.(html|csv|md|txt|json)$/iu;

function storageKey({ workspace_id, run_id, automation_run_id }) {
  return automation_run_id ? `${workspace_id}/automation/${automation_run_id}` : `${workspace_id}/${run_id}`;
}

function directory(artifact) {
  const root = process.env.P1_ARTIFACT_DIR || join(process.env.P1_DATA_DIR || ".p1-data", "artifacts");
  return resolve(/* turbopackIgnore: true */ root, storageKey(artifact));
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function stageArtifact(staged, { name, content, sourcePath }, id, key = name) {
  const format = typeof name === "string" && namePattern.exec(name)?.[1].toLowerCase();
  if (!format) throw new Error("Use a simple file name ending in .html, .csv, .md, .txt or .json.");
  if (typeof content !== "string" || !content.length || content.includes("\0")) {
    throw new Error("Use nonempty UTF-8 text up to 256 KiB per file.");
  }
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > maxBytes || bytes.toString("utf8") !== content) {
    throw new Error("Use nonempty UTF-8 text up to 256 KiB per file.");
  }
  const existing = staged.get(key);
  if (!existing && staged.size >= maxFiles) throw new Error("Deliver up to eight files per run.");
  if (format === "html") checkStaticHTML(content);
  if (format === "csv") checkCSV(content);
  if (format === "json") JSON.parse(content);
  staged.set(key, { id: existing?.id ?? id ?? randomUUID(), name, format, size: bytes.length, sha256: digest(bytes), sourcePath, bytes });
}

export function artifactTool(staged, signal) {
  return {
    name: "publish_artifact",
    label: "Deliver a file",
    description: "Deliver a complete .html, .csv, .md, .txt or .json file in the final reply when the user asks for a file, report or downloadable output. HTML is a single static document with no scripts or external resources. Pass the file contents directly. The workbench provides preview and download links when the reply completes.",
    parameters: Type.Object({ name: Type.String({ maxLength: 120 }), content: Type.String({ maxLength: maxBytes }) }),
    async execute(_toolCallId, file) {
      signal.throwIfAborted();
      stageArtifact(staged, file);
      return { content: [{ type: "text", text: `${file.name} is ready to attach to this reply. The workbench adds its download link.` }] };
    },
  };
}

async function writeArtifact(folder, artifact, bytes) {
  const path = join(/* turbopackIgnore: true */ folder, artifact.id);
  const temporary = `${path}.tmp`;
  // The caller holds the run lock. A retry can reuse a complete, verified file.
  try {
    await readArtifact(artifact);
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await rm(temporary, { force: true });
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function commitArtifacts(client, run, staged) {
  if (!staged.size) return [];
  const source = {
    workspace_id: run.workspace_id,
    run_id: run.session_id ? run.id : null,
    automation_run_id: run.session_id ? null : run.id,
  };
  const folder = directory(source);
  const limit = await lockStorage(client, source.workspace_id);
  if (limit != null) {
    let growth = 0;
    for (const { id, size } of staged.values()) growth += size - await fileSize(join(folder, id));
    await allowGrowth(source.workspace_id, limit, growth);
  }
  await mkdir(/* turbopackIgnore: true */ folder, { recursive: true, mode: 0o700 });
  const artifacts = [];
  for (const { bytes, sha256, ...artifact } of staged.values()) {
    await writeArtifact(folder, { ...artifact, ...source, sha256 }, bytes);
    await client.query(`
      INSERT INTO artifacts (id, workspace_id, session_id, run_id, automation_run_id, name, format, size, sha256, position, source_path)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `, [artifact.id, source.workspace_id, run.session_id ?? null, source.run_id, source.automation_run_id,
      artifact.name, artifact.format, artifact.size, sha256, artifacts.length, artifact.sourcePath]);
    artifacts.push({ ...artifact, sha256 });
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

const artifactProject = "coalesce(s.project_id, t.project_id)";
const publishedArtifact = `
    SELECT a.id, a.workspace_id, a.run_id, a.session_id, a.automation_run_id, a.name, a.format, a.size,
      a.sha256, a.source_path, a.created_at, ${artifactProject} AS project_id,
      coalesce(t.id, linked.id, c.id) AS source_run_id, coalesce(t.title, linked.title, s.title) AS run_title
    FROM artifacts a
    LEFT JOIN p1_runs c ON c.id = a.run_id
    LEFT JOIN p2_runs t ON t.id = a.automation_run_id
    LEFT JOIN p1_sessions s ON s.id = a.session_id AND s.workspace_id = a.workspace_id
    LEFT JOIN p2_runs linked ON linked.execution_id=c.id
    WHERE a.workspace_id = $1
      AND (coalesce(c.status,t.status)='completed' OR (c.status='failed' AND c.error=ANY($2::text[])))`;

export async function getArtifact(workspaceId, id, client = database()) {
  const { rows: [artifact] } = await client.query(`${publishedArtifact} AND a.id = $3`,
    [workspaceId, budgetLimitErrors, id]);
  if (!artifact) throw new RequestError("notFound", 404);
  return artifact;
}

export async function findArtifactByName(workspaceId, projectId, name, client) {
  if (typeof name !== "string" || !namePattern.test(name)) throw new RequestError("notFound", 404);
  const { rows: [artifact] } = await client.query(`${publishedArtifact}
    AND a.name = $3 AND (${artifactProject} = $4 OR ${artifactProject} IS NULL)
    ORDER BY (${artifactProject} IS NULL), a.created_at DESC, a.id LIMIT 1`,
  [workspaceId, budgetLimitErrors, name, projectId ?? null]);
  if (!artifact) throw new RequestError("notFound", 404);
  return artifact;
}

export function artifactInputPath({ id, name }) {
  return `/tmp/artifact-inputs/${id}/${name}`;
}

export async function artifactCatalog(workspaceId, projectId, includeUnassigned, name = "") {
  if (projectId && !(await database().query("SELECT FROM p5_projects WHERE id=$1 AND workspace_id=$2",
    [projectId, workspaceId])).rowCount) throw new RequestError("notFound", 404);
  const { rows } = await database().query(`
    SELECT a.id, a.name, a.format, a.size, a.sha256, a.source_path AS "sourcePath",
      a.created_at AS "createdAt", coalesce(t.id, linked.id, c.id) AS "runId",
      coalesce(t.title, linked.title, s.title) AS "runTitle"
    FROM artifacts a
    LEFT JOIN p1_runs c ON c.id=a.run_id
    LEFT JOIN p1_sessions s ON s.id=a.session_id
    LEFT JOIN p2_runs t ON t.id=a.automation_run_id
    LEFT JOIN p2_runs linked ON linked.execution_id=c.id
    WHERE a.workspace_id=$1
      AND (coalesce(c.status,t.status)='completed' OR (c.status='failed' AND c.error=ANY($4::text[])))
      AND (coalesce(s.project_id,t.project_id)=$2
        OR ($3 AND coalesce(s.project_id,t.project_id) IS NULL))
      AND ($5 = '' OR strpos(lower(a.name), lower($5)) > 0)
    ORDER BY a.created_at DESC, a.id LIMIT 200`, [workspaceId, projectId, includeUnassigned, budgetLimitErrors, name]);
  return rows;
}

export async function readArtifact(artifact) {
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
      headers["X-Accel-Redirect"] = `/_internal/artifacts/${storageKey(artifact)}/${artifact.id}`;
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
