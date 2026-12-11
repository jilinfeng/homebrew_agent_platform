ALTER TABLE p1_runs ADD COLUMN workspace_id uuid NOT NULL;
ALTER TABLE p1_events ADD COLUMN workspace_id uuid NOT NULL;

ALTER TABLE p1_runs
  DROP CONSTRAINT p1_runs_session_id_fkey,
  ADD UNIQUE (id, workspace_id),
  ADD FOREIGN KEY (session_id, workspace_id) REFERENCES p1_sessions(id, workspace_id) ON DELETE CASCADE;
ALTER TABLE p1_events
  DROP CONSTRAINT p1_events_run_id_fkey,
  ADD FOREIGN KEY (run_id, workspace_id) REFERENCES p1_runs(id, workspace_id) ON DELETE CASCADE;
ALTER TABLE p2_runs DROP CONSTRAINT p2_runs_chat_id_fkey,
  ADD FOREIGN KEY (chat_id, workspace_id) REFERENCES p1_sessions(id, workspace_id) ON DELETE SET NULL (chat_id);
ALTER TABLE p3_skill_versions ADD UNIQUE (id, workspace_id);
ALTER TABLE p1_runs DROP CONSTRAINT p1_runs_skill_version_id_fkey,
  ADD FOREIGN KEY (skill_version_id, workspace_id) REFERENCES p3_skill_versions(id, workspace_id) ON DELETE SET NULL (skill_version_id);
ALTER TABLE p2_tasks DROP CONSTRAINT p2_tasks_skill_version_id_fkey,
  ADD FOREIGN KEY (skill_version_id, workspace_id) REFERENCES p3_skill_versions(id, workspace_id) ON DELETE SET NULL (skill_version_id);
ALTER TABLE p2_runs DROP CONSTRAINT p2_runs_skill_version_id_fkey,
  ADD FOREIGN KEY (skill_version_id, workspace_id) REFERENCES p3_skill_versions(id, workspace_id) ON DELETE SET NULL (skill_version_id);
CREATE INDEX p1_runs_workspace ON p1_runs(workspace_id, id);
CREATE INDEX p1_events_workspace ON p1_events(workspace_id, run_id, seq);

CREATE SCHEMA workbench_scope;
REVOKE ALL ON SCHEMA workbench_scope FROM PUBLIC;

CREATE FUNCTION workbench_scope.actor() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT nullif(current_setting('workbench.actor', true), '')
$$;

CREATE FUNCTION workbench_scope.workspace() RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN current_setting('workbench.workspace', true) ~
    '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$'
    THEN current_setting('workbench.workspace', true)::uuid END
$$;

CREATE FUNCTION workbench_scope.user_workspace() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT id FROM public.p1_workspaces WHERE user_id = workbench_scope.actor()
$$;

CREATE FUNCTION workbench_scope.ensure_workspace() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE account_id text := workbench_scope.actor();
DECLARE workspace_id uuid;
BEGIN
  IF account_id IS NULL THEN RETURN NULL; END IF;
  workspace_id := workbench_scope.user_workspace();
  IF workspace_id IS NOT NULL THEN RETURN workspace_id; END IF;
  INSERT INTO public.p1_workspaces(user_id)
    SELECT id FROM public."user" WHERE id = account_id
    ON CONFLICT (user_id) DO NOTHING RETURNING id INTO workspace_id;
  RETURN coalesce(workspace_id, workbench_scope.user_workspace());
END $$;

CREATE FUNCTION workbench_scope.chat_candidates()
RETURNS TABLE(session_id uuid, workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.session_id, r.workspace_id FROM public.p1_runs r
  WHERE r.status IN ('queued', 'running') ORDER BY r.created_at, r.id
$$;

CREATE FUNCTION workbench_scope.automation_run(target uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT workspace_id FROM public.p2_runs WHERE id = target AND status IN ('queued', 'running', 'publishing')
$$;

CREATE FUNCTION workbench_scope.recovery_candidates() RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT id FROM public.p2_runs WHERE status IN ('queued', 'running', 'publishing')
    AND created_at < clock_timestamp() - interval '60 seconds' ORDER BY created_at LIMIT 50
$$;

CREATE FUNCTION workbench_scope.task_candidates(task_kind text, cutoff timestamptz, target uuid DEFAULT NULL)
RETURNS TABLE(id uuid, workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT id, workspace_id FROM public.p2_tasks
  WHERE status = 'active' AND kind = task_kind AND (
    (task_kind = 'cron' AND cron_after < cutoff) OR
    (task_kind = 'once' AND ((target IS NULL AND fire_at < cutoff) OR id = target))
  )
  ORDER BY fire_at, id LIMIT CASE WHEN task_kind = 'once' AND target IS NULL THEN 50 END
$$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workbench_scope FROM PUBLIC;

ALTER TABLE p1_workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY private_workspace ON p1_workspaces FOR SELECT TO workbench_web
  USING (user_id = (SELECT workbench_scope.actor()));

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'p1_sessions', 'p1_runs', 'p1_events', 'artifacts', 'p2_tasks', 'p2_runs',
    'p3_skills', 'p3_skill_versions', 'p3_memories', 'p3_context7'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY p5_worker_scope ON %I TO workbench_worker
      USING (workspace_id = (SELECT workbench_scope.workspace()))
      WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()))', relation);
    EXECUTE format('CREATE POLICY private_workspace ON %I TO workbench_web
      USING (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()))
      WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()))', relation);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA workbench_scope TO workbench_web, workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.workspace() TO workbench_web, workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.actor(), workbench_scope.user_workspace(),
  workbench_scope.ensure_workspace() TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.chat_candidates(), workbench_scope.automation_run(uuid),
  workbench_scope.recovery_candidates(), workbench_scope.task_candidates(text, timestamptz, uuid) TO workbench_worker;

GRANT SELECT ON p1_workspaces, p1_sessions, p1_runs, p1_events, artifacts,
  p2_tasks, p2_runs, p3_skills, p3_skill_versions, p3_memories, p3_context7 TO workbench_web;
GRANT INSERT ON p1_sessions, p1_runs, p2_tasks, p2_runs, p3_skills, p3_skill_versions, p3_memories, p3_context7 TO workbench_web;
GRANT UPDATE (updated_at) ON p1_sessions TO workbench_web;
GRANT UPDATE (cancel_requested) ON p1_runs TO workbench_web;
GRANT UPDATE (status, revision, cron_after) ON p2_tasks TO workbench_web;
GRANT UPDATE (status, error, cancel_requested, finished_at) ON p2_runs TO workbench_web;
GRANT UPDATE (enabled) ON p3_skills TO workbench_web;
GRANT UPDATE (kind, title, content, updated_at) ON p3_memories TO workbench_web;
GRANT UPDATE (enabled, credential, revision) ON p3_context7 TO workbench_web;
GRANT DELETE ON p3_memories TO workbench_web;

GRANT SELECT ON p1_sessions, p1_runs, p1_events, artifacts, p2_tasks, p2_runs,
  p3_skills, p3_skill_versions, p3_memories, p3_context7 TO workbench_worker;
GRANT INSERT ON p1_events, artifacts, p2_runs TO workbench_worker;
GRANT UPDATE (session_file) ON p1_sessions TO workbench_worker;
GRANT UPDATE (seq, answer, status, error, artifact_delivery) ON p1_runs TO workbench_worker;
GRANT UPDATE (status, cron_after) ON p2_tasks TO workbench_worker;
GRANT UPDATE (status, started_at, finished_at, script_exit_code, error, artifact_delivery, sources) ON p2_runs TO workbench_worker;

GRANT SELECT ON "user", account TO workbench_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON session, verification TO workbench_web;
