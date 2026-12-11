CREATE TABLE p3_skills (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (workspace_id, name)
);

CREATE TABLE p3_skill_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  name text NOT NULL,
  version text NOT NULL,
  description text NOT NULL,
  instructions text NOT NULL,
  keywords text[] NOT NULL,
  manual_only boolean NOT NULL,
  attachments jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id, name) REFERENCES p3_skills(workspace_id, name) ON DELETE CASCADE,
  UNIQUE (workspace_id, name, version)
);
CREATE INDEX p3_skill_version_latest ON p3_skill_versions(workspace_id, name, created_at DESC, id DESC);

CREATE TABLE p3_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('preference', 'fact', 'decision')),
  title text NOT NULL,
  content text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX p3_memories_workspace ON p3_memories(workspace_id, updated_at DESC);

CREATE TABLE p3_context7 (
  workspace_id uuid PRIMARY KEY REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  credential text,
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);

ALTER TABLE p1_runs ADD COLUMN skill_version_id uuid REFERENCES p3_skill_versions(id) ON DELETE SET NULL;
ALTER TABLE p2_tasks ADD COLUMN skill_version_id uuid REFERENCES p3_skill_versions(id) ON DELETE SET NULL;
ALTER TABLE p2_runs ADD COLUMN skill_version_id uuid REFERENCES p3_skill_versions(id) ON DELETE SET NULL;

ALTER TABLE p2_tasks ADD COLUMN script_id text, ADD COLUMN script_input text,
  ADD CONSTRAINT p2_tasks_script_fields CHECK ((script_id IS NULL) = (script_input IS NULL) AND
    (script_id IS NULL OR (script_id = 'text-summary' AND skill_version_id IS NULL)));
ALTER TABLE p2_runs ADD COLUMN script_id text, ADD COLUMN script_input text,
  ADD COLUMN script_exit_code smallint CHECK (script_exit_code BETWEEN 0 AND 255),
  ADD CONSTRAINT p2_runs_script_fields CHECK ((script_id IS NULL) = (script_input IS NULL) AND
    (script_id IS NULL OR (script_id = 'text-summary' AND skill_version_id IS NULL)));
