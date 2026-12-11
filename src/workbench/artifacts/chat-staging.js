import { stageArtifact } from "./artifacts.js";
import { transaction } from "../../database/client.js";
import { RequestError } from "../request.js";

export async function stagedChatFiles(client, runId) {
  const { rows } = await client.query(`
    SELECT id, name, content, size, sha256, staged_at, source_path AS "sourcePath" FROM p5_chat_artifact_staging
    WHERE run_id = $1 ORDER BY position`, [runId]);
  return rows;
}

export async function stagedChatFile(client, runId, operationId) {
  const { rows: [file] } = await client.query(`
    SELECT id, name FROM p5_chat_artifact_staging WHERE run_id = $1 AND operation_id = $2`,
  [runId, operationId]);
  return file;
}

export async function stageChatFile(client, run, operationId, file, authorize) {
  if (typeof operationId !== "string" || !operationId || operationId.length > 256) {
    throw new RequestError("invalidArtifactRequest", 400);
  }
  return transaction(client, async (connection) => {
    await authorize(connection);
    const existing = await stagedChatFile(connection, run.id, operationId);
    if (existing) return existing;
    const staged = new Map();
    stageArtifact(staged, file);
    const { id, name, size, sha256 } = staged.get(file.name);
    const { rows: [{ count }] } = await connection.query(
      "SELECT count(*)::int AS count FROM p5_chat_artifact_staging WHERE run_id = $1", [run.id]);
    if (count >= 8) throw new RequestError("artifactLimit", 409);
    await connection.query(`
      INSERT INTO p5_chat_artifact_staging(id, workspace_id, session_id, run_id, project_id,
        operation_id, name, content, size, sha256, position, source_path)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, run.workspace_id, run.session_id, run.id, run.project_id ?? null, operationId, name, file.content, size, sha256, count, file.sourcePath]);
    return { id, name };
  });
}
