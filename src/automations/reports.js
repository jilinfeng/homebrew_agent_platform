import { createHash } from "node:crypto";
import { readArtifact, stageArtifact } from "../workbench/artifacts/artifacts.js";
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";

export function briefingArtifact(run, content) {
  return { name: `briefing-${run.id}.md`, content };
}

export function stageAutomationArtifacts(run, files) {
  const staged = new Map();
  if (!Array.isArray(files) || !files.length || files.length > 8) throw new Error("Invalid automation delivery");
  for (const { name, content } of files) {
    const hex = createHash("sha256").update(JSON.stringify(["automation", run.workspace_id, run.id, name])).digest("hex");
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    if (staged.has(name)) throw new Error("Duplicate automation artifact name");
    stageArtifact(staged, { name, content }, id);
  }
  return staged;
}

export function preparedAutomationArtifacts(run) {
  return stageAutomationArtifacts(run, run.artifact_delivery);
}

export async function downloadReport(workspaceId, runId) {
  const { rows: [artifact] } = await database().query(`
    SELECT a.* FROM p2_runs r JOIN artifacts a ON r.workspace_id = a.workspace_id
      AND (r.id = a.automation_run_id OR r.execution_id = a.run_id)
    WHERE r.id = $1 AND r.workspace_id = $2 AND r.status = 'completed' AND a.format = 'md'
    ORDER BY a.position LIMIT 1
  `, [runId, workspaceId]);
  if (!artifact) throw new RequestError("notFound", 404);
  return (await readArtifact(artifact)).toString("utf8");
}
