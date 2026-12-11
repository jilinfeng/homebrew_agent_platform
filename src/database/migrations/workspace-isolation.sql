CREATE TABLE p5_members (
  tenant_id uuid NOT NULL REFERENCES p1_tenants(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE UNIQUE INDEX p5_one_owner ON p5_members(tenant_id) WHERE role = 'owner' AND revoked_at IS NULL;
CREATE INDEX p5_active_workspaces ON p5_members(user_id, tenant_id) WHERE revoked_at IS NULL;

INSERT INTO p5_members(tenant_id, user_id, role)
SELECT id, owner_id, 'owner' FROM p1_tenants;

-- This column now identifies the original personal workspace, independently of current ownership.
ALTER TABLE p1_tenants RENAME COLUMN owner_id TO personal_user_id;
ALTER TABLE p1_tenants DROP CONSTRAINT p1_tenants_owner_id_fkey,
  ALTER COLUMN personal_user_id DROP NOT NULL,
  ADD FOREIGN KEY (personal_user_id) REFERENCES "user"(id) ON DELETE SET NULL;

-- A NULL actor marks historical runs or an automatic workspace job.
ALTER TABLE p1_runs ADD COLUMN workspace_id uuid,
  ADD COLUMN actor_id text;
ALTER TABLE p1_events ADD COLUMN workspace_id uuid;
ALTER TABLE p2_runs ADD COLUMN actor_id text;
UPDATE p1_runs r SET workspace_id = s.workspace_id FROM p1_sessions s WHERE r.session_id = s.id;
UPDATE p1_events e SET workspace_id = r.workspace_id FROM p1_runs r WHERE e.run_id = r.id;

-- Report one concrete row and its relationship on each failure. The enclosing transaction rolls back.
DO $$
DECLARE conflict record;
BEGIN
  SELECT * INTO conflict FROM (
    SELECT 'p1_tenants.workspace' AS relation, t.id AS row_id FROM p1_tenants t
    WHERE NOT EXISTS (SELECT FROM p1_workspaces w WHERE w.tenant_id = t.id)
    UNION ALL
    SELECT 'p1_runs.session_id', id FROM p1_runs WHERE workspace_id IS NULL
    UNION ALL
    SELECT 'p1_events.run_id', run_id FROM p1_events WHERE workspace_id IS NULL
    UNION ALL
    SELECT 'p2_runs.chat_id', r.id FROM p2_runs r
    JOIN p1_sessions s ON s.id = r.chat_id WHERE r.workspace_id <> s.workspace_id
    UNION ALL
    SELECT 'p1_runs.skill_version_id', r.id FROM p1_runs r
    JOIN p3_skill_versions s ON s.id = r.skill_version_id WHERE r.workspace_id <> s.workspace_id
    UNION ALL
    SELECT 'p2_tasks.skill_version_id', t.id FROM p2_tasks t
    JOIN p3_skill_versions s ON s.id = t.skill_version_id WHERE t.workspace_id <> s.workspace_id
    UNION ALL
    SELECT 'p2_runs.skill_version_id', r.id FROM p2_runs r
    JOIN p3_skill_versions s ON s.id = r.skill_version_id WHERE r.workspace_id <> s.workspace_id
  ) AS violations LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'P5 ownership conflict: % in row %', conflict.relation, conflict.row_id;
  END IF;
END $$;

ALTER TABLE p1_runs ALTER COLUMN workspace_id SET NOT NULL,
  DROP CONSTRAINT p1_runs_session_id_fkey,
  ADD UNIQUE (id, workspace_id),
  ADD FOREIGN KEY (session_id, workspace_id) REFERENCES p1_sessions(id, workspace_id) ON DELETE CASCADE;
ALTER TABLE p1_events ALTER COLUMN workspace_id SET NOT NULL,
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
CREATE INDEX p1_runs_active_actor ON p1_runs(workspace_id, actor_id) WHERE status IN ('queued', 'running');
CREATE INDEX p2_runs_active_actor ON p2_runs(workspace_id, actor_id) WHERE status IN ('queued', 'running', 'publishing');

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

CREATE FUNCTION workbench_scope.role_for(target uuid, actor_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT m.role FROM public.p5_members m
  JOIN public.p1_workspaces w ON w.tenant_id = m.tenant_id
  WHERE w.id = target AND m.user_id = actor_id AND m.revoked_at IS NULL
$$;

CREATE FUNCTION workbench_scope.actor_role() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT workbench_scope.role_for(workbench_scope.workspace(), workbench_scope.actor())
$$;

CREATE FUNCTION workbench_scope.visible_workspace(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT workbench_scope.role_for(target, workbench_scope.actor()) IS NOT NULL
$$;

CREATE FUNCTION workbench_scope.run_allowed(actor_id text, manager boolean DEFAULT false) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT actor_id IS NULL OR coalesce(
    workbench_scope.role_for(workbench_scope.workspace(), actor_id) =
      ANY (CASE WHEN manager THEN ARRAY['owner', 'admin'] ELSE ARRAY['owner', 'admin', 'member'] END), false)
$$;

-- New accounts lazily acquire a personal workspace. Transferred or revoked workspaces never get reseeded.
CREATE FUNCTION workbench_scope.personal() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE actor_id text := workbench_scope.actor();
DECLARE tenant uuid;
DECLARE workspace_id uuid;
BEGIN
  IF actor_id IS NULL OR NOT EXISTS (SELECT FROM public."user" WHERE id = actor_id) THEN RETURN NULL; END IF;
  SELECT w.id INTO workspace_id FROM public.p1_workspaces w JOIN public.p1_tenants t ON w.tenant_id = t.id
  WHERE t.personal_user_id = actor_id;
  IF FOUND THEN RETURN workspace_id; END IF;
  INSERT INTO public.p1_tenants(personal_user_id) VALUES (actor_id)
    ON CONFLICT (personal_user_id) DO NOTHING RETURNING id INTO tenant;
  IF NOT FOUND THEN
    SELECT w.id INTO workspace_id FROM public.p1_workspaces w JOIN public.p1_tenants t ON w.tenant_id = t.id
    WHERE t.personal_user_id = actor_id;
    RETURN workspace_id;
  END IF;
  INSERT INTO public.p1_workspaces(tenant_id) VALUES (tenant) RETURNING id INTO workspace_id;
  INSERT INTO public.p5_members(tenant_id, user_id, role) VALUES (tenant, actor_id, 'owner');
  RETURN workspace_id;
END $$;

CREATE FUNCTION workbench_scope.workspaces()
RETURNS TABLE(id uuid, "tenantId" uuid, role text, personal boolean, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT w.id, m.tenant_id, m.role, coalesce(t.personal_user_id = m.user_id, false), u.name
  FROM public.p5_members m JOIN public.p1_workspaces w ON w.tenant_id = m.tenant_id
  JOIN public.p1_tenants t ON t.id = m.tenant_id
  JOIN public.p5_members owner ON owner.tenant_id = t.id AND owner.role = 'owner' AND owner.revoked_at IS NULL
  JOIN public."user" u ON u.id = owner.user_id
  WHERE m.user_id = workbench_scope.actor() AND m.revoked_at IS NULL
  ORDER BY 4 DESC, 5, 1
$$;

CREATE FUNCTION workbench_scope.resource_workspace(resource text, resource_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT resource_row.workspace_id
  FROM (
    SELECT workspace_id FROM public.p1_sessions WHERE resource = 'chat' AND id = resource_id
    UNION ALL SELECT workspace_id FROM public.p1_runs WHERE resource = 'run' AND id = resource_id
    UNION ALL SELECT workspace_id FROM public.artifacts WHERE resource = 'artifact' AND id = resource_id
    UNION ALL SELECT workspace_id FROM public.p2_runs WHERE resource = 'report' AND id = resource_id
    UNION ALL SELECT workspace_id FROM public.p3_skill_versions WHERE resource = 'skill' AND id = resource_id
  ) AS resource_row
  WHERE workbench_scope.role_for(resource_row.workspace_id, workbench_scope.actor()) IS NOT NULL
$$;

CREATE FUNCTION workbench_scope.members()
RETURNS TABLE(email text, name text, role text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF coalesce(workbench_scope.actor_role(), '') NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT u.email, u.name, m.role FROM public.p5_members m
  JOIN public.p1_workspaces w ON w.tenant_id = m.tenant_id
  JOIN public."user" u ON u.id = m.user_id
  WHERE w.id = workbench_scope.workspace() AND m.revoked_at IS NULL ORDER BY u.email;
END $$;

CREATE FUNCTION workbench_scope.change_member(target_email text, action text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE selected_workspace uuid := workbench_scope.workspace();
DECLARE tenant uuid;
DECLARE actor_id text := workbench_scope.actor();
DECLARE actor_role text;
DECLARE target_id text;
DECLARE target_role text;
BEGIN
  -- Serialize role changes and recheck the caller after taking the lock.
  SELECT w.tenant_id INTO tenant FROM public.p1_workspaces w
  JOIN public.p1_tenants t ON t.id = w.tenant_id WHERE w.id = selected_workspace FOR UPDATE OF t;
  actor_role := workbench_scope.role_for(selected_workspace, actor_id);
  IF coalesce(actor_role, '') NOT IN ('owner', 'admin') OR
      (action IN ('admin', 'transfer') AND actor_role <> 'owner') THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT u.id INTO target_id FROM public."user" u WHERE u.email = target_email;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT m.role INTO target_role FROM public.p5_members m
    WHERE m.tenant_id = tenant AND m.user_id = target_id AND m.revoked_at IS NULL;
  IF target_role = 'owner' OR (target_role = 'admin' AND actor_role <> 'owner') THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;

  IF action = 'remove' THEN
    IF target_role IS NULL THEN RETURN false; END IF;
    UPDATE public.p5_members SET revoked_at = clock_timestamp() WHERE tenant_id = tenant AND user_id = target_id;
    UPDATE public.p1_runs r SET cancel_requested = true
      WHERE r.workspace_id = selected_workspace AND r.actor_id = target_id AND r.status IN ('queued', 'running');
    UPDATE public.p2_runs r SET cancel_requested = true
      WHERE r.workspace_id = selected_workspace AND r.actor_id = target_id AND r.status IN ('queued', 'running', 'publishing');
  ELSIF action = 'transfer' THEN
    IF target_role IS NULL THEN RETURN false; END IF;
    UPDATE public.p5_members SET role = 'admin' WHERE tenant_id = tenant AND user_id = actor_id;
    UPDATE public.p5_members SET role = 'owner' WHERE tenant_id = tenant AND user_id = target_id;
  ELSIF action IN ('member', 'admin') THEN
    INSERT INTO public.p5_members(tenant_id, user_id, role) VALUES (tenant, target_id, action)
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, revoked_at = NULL;
  ELSE
    RAISE EXCEPTION 'Invalid member action' USING ERRCODE = '22023';
  END IF;
  RETURN true;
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

ALTER TABLE p1_tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY p5_tenant_read ON p1_tenants FOR SELECT TO workbench_web
  USING (EXISTS (SELECT FROM p5_members m WHERE m.tenant_id = p1_tenants.id));
ALTER TABLE p1_workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY p5_workspace_read ON p1_workspaces FOR SELECT TO workbench_web
  USING (workbench_scope.visible_workspace(id));
ALTER TABLE p5_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY p5_members_read ON p5_members FOR SELECT TO workbench_web
  USING (user_id = workbench_scope.actor() AND revoked_at IS NULL);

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
    EXECUTE format('CREATE POLICY p5_web_read ON %I FOR SELECT TO workbench_web
      USING (workspace_id = (SELECT workbench_scope.workspace()) AND (SELECT workbench_scope.actor_role()) IS NOT NULL)', relation);
    IF relation NOT IN ('p1_events', 'artifacts') THEN
      EXECUTE format('CREATE POLICY p5_web_write ON %I TO workbench_web
        USING (workspace_id = (SELECT workbench_scope.workspace()) AND (SELECT workbench_scope.actor_role()) = ANY (%L::text[]))
        WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()) AND (SELECT workbench_scope.actor_role()) = ANY (%L::text[]))',
        relation,
        CASE WHEN relation IN ('p1_sessions', 'p1_runs', 'p3_memories') THEN '{owner,admin,member}' ELSE '{owner,admin}' END,
        CASE WHEN relation IN ('p1_sessions', 'p1_runs', 'p3_memories') THEN '{owner,admin,member}' ELSE '{owner,admin}' END);
    END IF;
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA workbench_scope TO workbench_web, workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.workspace() TO workbench_web, workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.actor(), workbench_scope.actor_role(), workbench_scope.visible_workspace(uuid),
  workbench_scope.personal(), workbench_scope.workspaces(), workbench_scope.resource_workspace(text, uuid),
  workbench_scope.members(), workbench_scope.change_member(text, text) TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.run_allowed(text, boolean) TO workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.chat_candidates(), workbench_scope.automation_run(uuid),
  workbench_scope.recovery_candidates(), workbench_scope.task_candidates(text, timestamptz, uuid) TO workbench_worker;

GRANT SELECT ON p1_tenants, p1_workspaces, p5_members, p1_sessions, p1_runs, p1_events, artifacts,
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
