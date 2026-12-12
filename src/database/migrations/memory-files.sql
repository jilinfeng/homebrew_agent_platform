-- migrateMemories has already written and verified each file in this transaction.
ALTER TABLE p3_memories
  ALTER COLUMN hash SET NOT NULL,
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  ADD COLUMN locked boolean NOT NULL DEFAULT true,
  ADD COLUMN project_id uuid,
  ADD FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id) ON DELETE CASCADE,
  DROP COLUMN title, DROP COLUMN content;
CREATE INDEX memory_scope ON p3_memories(workspace_id, project_id, updated_at DESC);
GRANT UPDATE (hash, revision, locked) ON p3_memories TO workbench_web;
