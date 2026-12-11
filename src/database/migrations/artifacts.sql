ALTER TABLE p1_sessions ADD UNIQUE (id, workspace_id);
ALTER TABLE p1_runs ADD UNIQUE (id, session_id);

CREATE TABLE artifacts (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  run_id uuid NOT NULL,
  name text NOT NULL,
  format text NOT NULL CHECK (format IN ('html', 'csv', 'md')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 262144),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  position integer NOT NULL,
  UNIQUE (run_id, name),
  UNIQUE (run_id, position),
  FOREIGN KEY (session_id, workspace_id) REFERENCES p1_sessions(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, session_id) REFERENCES p1_runs(id, session_id) ON DELETE CASCADE
);
