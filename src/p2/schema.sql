CREATE TABLE IF NOT EXISTS p2_tasks (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  title text NOT NULL,
  topic text NOT NULL,
  model text NOT NULL CHECK (model IN ('qwen', 'deepseek', 'glm')),
  kind text NOT NULL CHECK (kind IN ('manual', 'once', 'cron')),
  timezone text NOT NULL,
  fire_at timestamptz,
  cron text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'finished')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, workspace_id),
  CHECK ((kind = 'once') = (fire_at IS NOT NULL)),
  CHECK ((kind = 'cron') = (cron IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS p2_tasks_workspace_recent ON p2_tasks(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS p2_runs (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  task_id uuid,
  chat_id uuid REFERENCES p1_sessions(id) ON DELETE SET NULL,
  title text NOT NULL,
  topic text NOT NULL,
  model text NOT NULL CHECK (model IN ('qwen', 'deepseek', 'glm')),
  source text NOT NULL CHECK (source IN ('manual', 'once', 'cron', 'chat')),
  scheduled_for timestamptz,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'publishing', 'completed', 'failed', 'cancelled', 'skipped')),
  cancel_requested boolean NOT NULL DEFAULT false,
  error text,
  report text,
  sources jsonb,
  report_sha256 text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  FOREIGN KEY (task_id, workspace_id) REFERENCES p2_tasks(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS p2_runs_workspace_recent ON p2_runs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS p2_runs_unfinished ON p2_runs(created_at)
  WHERE status IN ('queued', 'running', 'publishing');
