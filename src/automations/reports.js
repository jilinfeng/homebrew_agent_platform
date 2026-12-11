import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { commitArtifacts, readArtifact, stageArtifact } from "../workbench/artifacts/artifacts.js";
import { database, transaction } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { fileDirectory } from "../workbench/workspaces/files.js";

export function reportDigest(markdown) {
  return createHash("sha256").update(markdown).digest("hex");
}

async function reportPath(workspaceId, runId) {
  if (!uuid.test(runId)) throw new RequestError("notFound", 404);
  const directory = join(/* turbopackIgnore: true */ await fileDirectory(workspaceId), "reports");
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

function checkedReport(markdown, digest) {
  if (typeof markdown !== "string" || reportDigest(markdown) !== digest) {
    throw new Error("Briefing payload does not match its digest");
  }
  return markdown;
}

export function briefingArtifact(run, content) {
  return { name: `briefing-${run.id}.md`, content };
}

export function stageAutomationArtifacts(run, files) {
  const staged = new Map();
  if (!Array.isArray(files) || !files.length || files.length > 8) throw new Error("Invalid automation delivery");
  for (const { name, content } of files) {
    const hex = reportDigest(JSON.stringify(["automation", run.workspace_id, run.id, name]));
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    if (staged.has(name)) throw new Error("Duplicate automation artifact name");
    stageArtifact(staged, { name, content }, id);
  }
  return staged;
}

function legacyArtifact(run, content) {
  return run.script_id ? { name: "text-summary.md", content } : briefingArtifact(run, content);
}

export function preparedAutomationArtifacts(run) {
  return stageAutomationArtifacts(run, run.artifact_delivery ??
    [legacyArtifact(run, checkedReport(run.report, run.report_sha256))]);
}

async function legacyMarkdown(run) {
  const markdown = await readReport(await reportPath(run.workspace_id, run.id)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return run.report;
  });
  return checkedReport(markdown, run.report_sha256);
}

export async function migrateLegacyReports(client) {
  for (;;) {
    const { rows } = await client.query(`
      SELECT r.id, r.workspace_id, r.report, r.report_sha256, r.script_id
      FROM p2_runs r
      WHERE r.status = 'completed' AND r.report_sha256 IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM artifacts a WHERE a.automation_run_id = r.id
      )
      ORDER BY r.id LIMIT 50
    `);
    if (!rows.length) return;
    for (const run of rows) {
      await transaction(client, async (connection) => {
        // Serialize with a concurrent deletion of the run or workspace.
        const found = await connection.query(`
          SELECT 1 FROM p2_runs WHERE id = $1 AND status = 'completed' FOR UPDATE
        `, [run.id]);
        if (!found.rowCount) return;
        const markdown = await legacyMarkdown(run);
        const file = legacyArtifact(run, markdown);
        await commitArtifacts(connection, run, stageAutomationArtifacts(run, [file]));
      });
    }
  }
}

export async function downloadReport(workspaceId, runId) {
  const { rows: [run] } = await database().query(`
    SELECT r.id, r.workspace_id, r.report, r.report_sha256,
      (SELECT to_jsonb(a) FROM artifacts a WHERE a.automation_run_id = r.id AND a.format = 'md' ORDER BY a.position LIMIT 1) AS artifact
    FROM p2_runs r WHERE r.id = $1 AND r.workspace_id = $2 AND r.status = 'completed'
  `, [runId, workspaceId]);
  if (!run) throw new RequestError("notFound", 404);
  if (run.artifact) return (await readArtifact(run.artifact)).toString("utf8");
  if (!run.report_sha256) throw new RequestError("notFound", 404);
  return legacyMarkdown(run);
}
