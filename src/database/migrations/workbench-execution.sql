ALTER TABLE p1_runs ADD COLUMN work_dir text NOT NULL DEFAULT '',
  ADD COLUMN input_artifacts uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN approval_revoked boolean NOT NULL DEFAULT false;
ALTER TABLE p2_tasks ADD COLUMN project_id uuid, ADD COLUMN work_dir text NOT NULL DEFAULT '',
  ADD COLUMN input_artifacts uuid[] NOT NULL DEFAULT '{}',
  ADD FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id);
ALTER TABLE p2_runs ADD COLUMN project_id uuid, ADD COLUMN work_dir text NOT NULL DEFAULT '',
  ADD COLUMN input_artifacts uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN execution_id uuid UNIQUE,
  ADD FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id),
  ADD FOREIGN KEY (execution_id, workspace_id) REFERENCES p1_runs(id, workspace_id);
ALTER TABLE artifacts ADD COLUMN source_path text, ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE p5_chat_artifact_staging ADD COLUMN source_path text;
GRANT INSERT ON p1_sessions, p1_runs TO workbench_worker;
GRANT UPDATE (execution_id) ON p2_runs TO workbench_worker;
GRANT UPDATE (project_id, work_dir, input_artifacts) ON p2_tasks TO workbench_web;

CREATE OR REPLACE FUNCTION workbench_scope.recovery_candidates() RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT id FROM public.p2_runs
  WHERE status IN ('queued', 'running', 'publishing') AND execution_id IS NULL
    AND created_at < clock_timestamp() - interval '60 seconds' ORDER BY created_at LIMIT 50
$$;
