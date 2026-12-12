ALTER TABLE p1_sessions ADD COLUMN temporary boolean NOT NULL DEFAULT false;
ALTER TABLE p1_runs ADD COLUMN memory_context jsonb;
GRANT UPDATE (memory_context) ON p1_runs TO workbench_worker;
GRANT INSERT (id,workspace_id,project_id,kind,hash,locked,revision),
      UPDATE (kind,hash,locked,revision,updated_at) ON p3_memories TO workbench_worker;

CREATE TABLE memory_settings (
  workspace_id uuid PRIMARY KEY REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  endpoints jsonb NOT NULL DEFAULT '{}',
  excluded uuid[] NOT NULL DEFAULT '{}',
  version uuid NOT NULL DEFAULT gen_random_uuid()
);
ALTER TABLE memory_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY memory_owner ON memory_settings TO workbench_web
  USING (workspace_id=workbench_scope.workspace() AND workspace_id=workbench_scope.user_workspace())
  WITH CHECK (workspace_id=workbench_scope.workspace() AND workspace_id=workbench_scope.user_workspace());
CREATE POLICY memory_reader ON memory_settings FOR SELECT TO workbench_worker
  USING (workspace_id=workbench_scope.workspace());
GRANT SELECT,INSERT,UPDATE ON memory_settings TO workbench_web;
GRANT SELECT ON memory_settings TO workbench_worker;
INSERT INTO workbench_config.revisions(document)
SELECT jsonb_set(document,'{tools,memory_edit}','1') FROM workbench_config.head(NULL);
