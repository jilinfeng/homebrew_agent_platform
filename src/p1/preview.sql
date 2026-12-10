ALTER TABLE p1_sessions ADD COLUMN IF NOT EXISTS preview_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS p1_sessions_unique_preview ON p1_sessions(workspace_id, preview_id);
