CREATE TABLE p5_projects (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  git boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, workspace_id)
);

ALTER TABLE p1_sessions ADD COLUMN project_id uuid,
  ADD FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id);
CREATE INDEX p5_project_chats ON p1_sessions(project_id, updated_at DESC);

ALTER TABLE artifacts DROP CONSTRAINT artifacts_run_id_name_key;
CREATE TABLE p5_chat_artifact_staging (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  run_id uuid NOT NULL,
  project_id uuid,
  operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 1 AND 256),
  name text NOT NULL,
  content text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 262144),
  sha256 text NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 7),
  staged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, operation_id),
  UNIQUE (run_id, position),
  FOREIGN KEY (run_id, workspace_id) REFERENCES p1_runs(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, session_id) REFERENCES p1_runs(id, session_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, workspace_id) REFERENCES p1_sessions(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, workspace_id) REFERENCES p5_projects(id, workspace_id)
);

ALTER TABLE p5_projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY p5_project_worker ON p5_projects FOR SELECT TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()));
CREATE POLICY p5_project_web ON p5_projects TO workbench_web
  USING (workspace_id = (SELECT workbench_scope.workspace()) AND (SELECT workbench_scope.actor_role()) IS NOT NULL)
  WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()) AND (SELECT workbench_scope.actor_role()) IS NOT NULL);
GRANT SELECT, INSERT ON p5_projects TO workbench_web;
GRANT SELECT ON p5_projects TO workbench_worker;

ALTER TABLE p5_chat_artifact_staging ENABLE ROW LEVEL SECURITY;
CREATE POLICY p5_staging_worker ON p5_chat_artifact_staging TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()))
  WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()));
GRANT SELECT, INSERT, DELETE ON p5_chat_artifact_staging TO workbench_worker;

-- Host paths are derived from IDs, never from a tool call.
CREATE FUNCTION workbench_scope.sandbox_tenant() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT tenant_id FROM public.p1_workspaces WHERE id = workbench_scope.workspace()
$$;
REVOKE EXECUTE ON FUNCTION workbench_scope.sandbox_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.sandbox_tenant() TO workbench_worker, workbench_web;
