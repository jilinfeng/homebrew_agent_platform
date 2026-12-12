import { originalBytes, planImageFiles, publishImageFiles } from "../workbench/chat/image-files.js";
import { projectFileRoot } from "../workbench/projects/projects.js";
import { fileDirectory } from "../workbench/workspaces/files.js";

// Runs offline inside the schema transaction. A retry reuses verified files left by
// an interrupted migration. Never load the whole attachment table into memory.
export async function migrateImageFiles(client) {
  await client.query(`ALTER TABLE public.p1_chat_images
    ALTER COLUMN byte_size DROP EXPRESSION,
    ALTER COLUMN bytes DROP NOT NULL,
    ADD COLUMN sha256 text, ADD COLUMN file_scope text, ADD COLUMN file_path text`);
  let cursor = null;
  let count = 0;
  for (;;) {
    const { rows: [row] } = await client.query(`
      SELECT i.id, i.workspace_id, i.name, i.mime_type, i.bytes, i.byte_size, r.session_id,
        (r.created_at AT TIME ZONE 'Asia/Shanghai')::date::text AS date, s.project_id, p.git
      FROM p1_chat_images i JOIN p1_runs r ON r.id=i.run_id AND r.workspace_id=i.workspace_id
      JOIN p1_sessions s ON s.id=r.session_id AND s.workspace_id=i.workspace_id
      LEFT JOIN p5_projects p ON p.id=s.project_id AND p.workspace_id=s.workspace_id
      WHERE ($1::uuid IS NULL OR i.id > $1) ORDER BY i.id LIMIT 1`, [cursor]);
    if (!row) break;
    const workspace = row.workspace_id;
    const root = row.project_id ? projectFileRoot({ ...row, id: row.project_id }, row.session_id)
      : await fileDirectory(workspace);
    const plan = await planImageFiles(workspace, root, row.date,
      [{ name: row.name, mimeType: row.mime_type, bytes: row.bytes }]);
    await publishImageFiles(plan, root, async ([image]) => {
      await originalBytes(workspace, { sha256: image.sha256, byte_size: row.byte_size });
      await client.query(`UPDATE p1_chat_images SET sha256=$2, file_scope=$3, file_path=$4, bytes=NULL
        WHERE id=$1`, [row.id, image.sha256, row.project_id ? "project" : "workspace", image.path]);
    });
    cursor = row.id;
    count++;
  }
  return count;
}
