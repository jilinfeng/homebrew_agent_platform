import { RequestError, uuid } from "../request.js";
import { artifactInputPath, getArtifact } from "../artifacts/artifacts.js";

export function executionOptions({ workDir = "", artifactIds = [] } = {}) {
  // Reject obsolete requests rather than silently widening the requested scope.
  if (workDir !== "") throw new RequestError("invalidProjectPath", 400);
  if (!Array.isArray(artifactIds) || artifactIds.length > 8 ||
      artifactIds.some((id) => typeof id !== "string" || !uuid.test(id))) {
    throw new RequestError("invalidArtifactRequest", 400);
  }
  return { artifactIds: [...new Set(artifactIds.map((id) => id.toLowerCase()))] };
}

export async function executionArtifacts(workspaceId, projectId, ids, client) {
  const files = [];
  for (const id of ids) {
    const file = await getArtifact(workspaceId, id, client);
    if (file.project_id && file.project_id !== projectId) throw new RequestError("notFound", 404);
    files.push({ ...file, path: artifactInputPath(file) });
  }
  return files;
}
