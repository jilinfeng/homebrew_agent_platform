ALTER TABLE p2_runs ADD UNIQUE (id, workspace_id);
ALTER TABLE p2_runs ADD COLUMN artifact_delivery jsonb;
ALTER TABLE p1_runs ADD COLUMN artifact_delivery jsonb;

ALTER TABLE artifacts
  ALTER COLUMN session_id DROP NOT NULL,
  ALTER COLUMN run_id DROP NOT NULL,
  ADD COLUMN automation_run_id uuid,
  ADD CONSTRAINT artifacts_automation_run_workspace_fkey
    FOREIGN KEY (automation_run_id, workspace_id) REFERENCES p2_runs(id, workspace_id) ON DELETE CASCADE,
  ADD CONSTRAINT artifacts_single_run CHECK (
    (run_id IS NOT NULL AND session_id IS NOT NULL AND automation_run_id IS NULL) OR
    (run_id IS NULL AND session_id IS NULL AND automation_run_id IS NOT NULL)
  ),
  ADD UNIQUE (automation_run_id, name),
  ADD UNIQUE (automation_run_id, position),
  DROP CONSTRAINT artifacts_format_check,
  ADD CONSTRAINT artifacts_format_check CHECK (format IN ('html', 'csv', 'md', 'txt', 'json'));
