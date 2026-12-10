CREATE TABLE IF NOT EXISTS p1_tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL UNIQUE REFERENCES "user"(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS p1_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL UNIQUE REFERENCES p1_tenants(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS p1_sessions (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  session_file text
);
CREATE INDEX IF NOT EXISTS p1_sessions_workspace_updated ON p1_sessions(workspace_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS p1_runs (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES p1_sessions(id) ON DELETE CASCADE,
  model text NOT NULL CHECK (model IN ('qwen', 'deepseek', 'glm')),
  locale text NOT NULL CHECK (locale IN ('en', 'zh-CN')),
  prompt text NOT NULL,
  answer text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  error text,
  cancel_requested boolean NOT NULL DEFAULT false,
  seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS p1_runs_session_order ON p1_runs(session_id, created_at, id);
CREATE INDEX IF NOT EXISTS p1_runs_work_queue ON p1_runs(created_at) WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX IF NOT EXISTS p1_runs_one_writer
  ON p1_runs(session_id) WHERE status IN ('queued', 'running');
CREATE TABLE IF NOT EXISTS p1_events (
  run_id uuid NOT NULL REFERENCES p1_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (run_id, seq)
);
