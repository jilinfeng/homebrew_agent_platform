CREATE SCHEMA workbench_resource;
REVOKE ALL ON SCHEMA workbench_resource FROM PUBLIC;

CREATE TABLE workbench_resource.policies (
  workspace_id uuid REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  limits jsonb NOT NULL,
  UNIQUE NULLS NOT DISTINCT (workspace_id)
);
INSERT INTO workbench_resource.policies(limits) VALUES ('{}');

ALTER TABLE public.p1_runs ADD COLUMN resource_active boolean NOT NULL DEFAULT false;
ALTER TABLE public.p2_runs ADD COLUMN resource_active boolean NOT NULL DEFAULT false,
  ADD COLUMN resource_deferred boolean NOT NULL DEFAULT false;
CREATE INDEX resource_chat_candidates ON public.p1_runs(workspace_id, created_at) WHERE status IN ('queued','running');
CREATE INDEX resource_automation_candidates ON public.p2_runs(workspace_id, created_at)
  WHERE status IN ('queued','running','publishing') AND execution_id IS NULL;
GRANT UPDATE (resource_deferred) ON public.p2_runs TO workbench_worker;

CREATE FUNCTION workbench_resource.effective(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT '{"queue":2,"concurrency":1,"globalConcurrency":2,"chatSeconds":180,"automationSeconds":140,
    "cpuMillis":1000,"memoryMiB":256,"pids":64}'::jsonb || p.limits || coalesce(w.limits,'{}')
  FROM workbench_resource.policies p LEFT JOIN workbench_resource.policies w ON w.workspace_id=target
  WHERE p.workspace_id IS NULL
$$;

CREATE VIEW workbench_resource.current_runs AS
  SELECT r.workspace_id, r.resource_active AS active,
    NOT r.resource_active AND NOT r.cancel_requested
    AND (r.status='queued' OR r.approval_decision='approve' OR r.approval_resume IS NOT NULL) AS waiting
  FROM public.p1_runs r WHERE r.status IN ('queued','running')
  UNION ALL
  SELECT r.workspace_id, r.resource_active, NOT r.resource_active AND NOT r.cancel_requested AND r.status='queued'
  FROM public.p2_runs r WHERE r.status IN ('queued','running','publishing') AND r.execution_id IS NULL;

CREATE FUNCTION workbench_resource.occupancy(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object(
    'active',count(*) FILTER (WHERE r.active AND (target IS NULL OR workspace_id=target)),
    'waiting',count(*) FILTER (WHERE r.waiting AND (target IS NULL OR workspace_id=target)),
    'globalActive',count(*) FILTER (WHERE r.active),
    'globalWaiting',count(*) FILTER (WHERE r.waiting))
  FROM workbench_resource.current_runs r
$$;

CREATE FUNCTION workbench_scope.resource_limits() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT workbench_resource.effective(CASE
    WHEN session_user='workbench_web' THEN workbench_scope.user_workspace()
    ELSE workbench_scope.workspace() END)
$$;

CREATE FUNCTION workbench_scope.admit_queue() RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target uuid := workbench_scope.workspace(); policy jsonb; used jsonb;
BEGIN
  IF target IS NULL OR (session_user='workbench_web' AND target IS DISTINCT FROM workbench_scope.user_workspace())
    THEN RAISE EXCEPTION 'Workspace required' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(421807);
  policy := workbench_resource.effective(target);
  used := workbench_resource.occupancy(target);
  IF (used->>'waiting')::bigint >= (policy->>'queue')::int THEN RETURN 'resourceWorkspaceQueueFull'; END IF;
  IF (used->>'globalWaiting')::bigint >= (policy->>'globalQueue')::int THEN RETURN 'resourceGlobalQueueFull'; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION workbench_scope.reserve_run_resource(kind text,target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ws uuid := workbench_scope.workspace(); policy jsonb; used jsonb; held boolean; delegated boolean;
BEGIN
  IF kind='chat' THEN
    SELECT resource_active INTO held FROM public.p1_runs WHERE id=target AND workspace_id=ws
      AND status IN ('queued','running') AND NOT cancel_requested FOR UPDATE;
    SELECT EXISTS (SELECT FROM public.p2_runs WHERE execution_id=target AND workspace_id=ws) INTO delegated;
  ELSIF kind='automation' THEN
    SELECT resource_active INTO held FROM public.p2_runs WHERE id=target AND workspace_id=ws AND execution_id IS NULL
      AND status IN ('queued','running') AND NOT cancel_requested FOR UPDATE;
    delegated := true;
  END IF;
  IF held IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(421807);
  policy := workbench_resource.effective(ws);
  IF NOT held THEN
    used := workbench_resource.occupancy(ws);
    IF (used->>'active')::bigint >= (policy->>'concurrency')::int
      OR (used->>'globalActive')::bigint >= (policy->>'globalConcurrency')::int THEN RETURN NULL; END IF;
    IF kind='chat' THEN
      UPDATE public.p1_runs SET resource_active=true WHERE id=target;
    ELSE
      UPDATE public.p2_runs SET resource_active=true WHERE id=target;
    END IF;
  END IF;
  RETURN policy || jsonb_build_object('seconds',policy->CASE WHEN delegated THEN 'automationSeconds' ELSE 'chatSeconds' END);
END $$;

CREATE FUNCTION workbench_scope.release_chat_resource(target uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  UPDATE public.p1_runs SET resource_active=false WHERE id=target AND workspace_id=workbench_scope.workspace()
    AND (approval IS NOT NULL OR approval_resume IS NOT NULL);
$$;

CREATE FUNCTION workbench_scope.deferred_automations() RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH active AS MATERIALIZED (
    SELECT workspace_id,count(*) AS used FROM workbench_resource.current_runs WHERE active GROUP BY workspace_id
  )
  SELECT r.id FROM public.p2_runs r LEFT JOIN active a USING(workspace_id)
  WHERE r.resource_deferred AND r.execution_id IS NULL AND r.status IN ('queued','running','publishing')
    AND (r.cancel_requested OR r.status IN ('running','publishing') OR
      (coalesce(a.used,0) < (workbench_resource.effective(r.workspace_id)->>'concurrency')::int
        AND (SELECT coalesce(sum(used),0) FROM active) < (workbench_resource.effective(NULL)->>'globalConcurrency')::int))
  ORDER BY r.created_at,r.id LIMIT 100
$$;

CREATE OR REPLACE FUNCTION workbench_scope.recovery_candidates() RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT id FROM public.p2_runs WHERE status IN ('queued','running','publishing') AND execution_id IS NULL
    AND NOT resource_deferred AND created_at < clock_timestamp() - interval '60 seconds' ORDER BY created_at LIMIT 50
$$;

CREATE OR REPLACE FUNCTION workbench_scope.chat_candidates()
RETURNS TABLE(session_id uuid, workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.session_id,r.workspace_id FROM public.p1_runs r
  WHERE r.status IN ('queued','running') AND (
    r.approval IS NULL OR r.approval_decision IS NOT NULL OR r.cancel_requested OR r.approval_revoked OR r.resource_active
    OR (r.approval->>'expiresAt')::timestamptz <= now()
    OR EXISTS (SELECT FROM public.p5_chat_sandbox_slots s WHERE s.run_id=r.id)
  ) ORDER BY r.created_at,r.id
$$;

-- The physical sandbox slot lasts until the supervisor confirms that the container stopped.
-- The application slot already enforces workspace and global concurrency.
DROP INDEX public.p5_chat_sandbox_one_per_workspace;
CREATE OR REPLACE FUNCTION workbench_scope.reserve_chat_sandbox(target uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE workspace uuid := workbench_scope.workspace(); winner uuid; admitted boolean; policy jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(1658234948);
  IF NOT EXISTS (SELECT FROM public.p1_runs r WHERE r.id=target AND r.workspace_id=workspace
    AND r.status='running' AND NOT r.cancel_requested) THEN RETURN 'stopped'; END IF;
  policy := workbench_resource.effective(workspace);
  SELECT active INTO admitted FROM public.p5_chat_sandbox_slots WHERE run_id=target;
  IF admitted THEN RETURN 'active'; END IF;
  IF NOT FOUND THEN
    IF (SELECT count(*) FROM public.p5_chat_sandbox_slots WHERE workspace_id=workspace AND NOT active) >= (policy->>'queue')::int
      THEN RETURN 'limited'; END IF;
    INSERT INTO public.p5_chat_sandbox_slots(run_id,workspace_id) VALUES(target,workspace);
  END IF;
  IF (SELECT count(*) FROM public.p5_chat_sandbox_slots WHERE active) >= (policy->>'globalConcurrency')::int
    THEN RETURN 'queued'; END IF;
  SELECT s.run_id INTO winner FROM public.p5_chat_sandbox_slots s
    LEFT JOIN public.p5_chat_sandbox_turns t USING(workspace_id)
  WHERE NOT s.active AND (SELECT count(*) FROM public.p5_chat_sandbox_slots a WHERE a.active AND a.workspace_id=s.workspace_id)
    < (workbench_resource.effective(s.workspace_id)->>'concurrency')::int
  ORDER BY t.granted_at NULLS FIRST,s.queued_at,s.run_id LIMIT 1;
  IF target IS DISTINCT FROM winner THEN RETURN 'queued'; END IF;
  UPDATE public.p5_chat_sandbox_slots SET active=true WHERE run_id=target;
  INSERT INTO public.p5_chat_sandbox_turns VALUES(workspace,clock_timestamp())
    ON CONFLICT(workspace_id) DO UPDATE SET granted_at=excluded.granted_at;
  RETURN 'active';
END $$;

CREATE TABLE workbench_resource.denials (
  workspace_id uuid NOT NULL REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  kind text NOT NULL,
  id uuid NOT NULL,
  error text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,kind,id,error)
);
CREATE INDEX resource_denials_at ON workbench_resource.denials(at DESC);

CREATE FUNCTION workbench_scope.record_resource_denial(kind text,target uuid,reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ws uuid := workbench_scope.workspace(); run record;
BEGIN
  IF ws IS NULL OR kind NOT IN ('chat','automation') OR target IS NULL THEN RETURN; END IF;
  IF session_user='workbench_web' AND (ws IS DISTINCT FROM workbench_scope.user_workspace()
    OR reason NOT IN ('resourceWorkspaceQueueFull','resourceGlobalQueueFull')) THEN RETURN; END IF;
  IF reason NOT IN ('resourceWorkspaceQueueFull','resourceGlobalQueueFull','resourceStorageFull',
    'resourceSandboxStorageFull','resourceMemoryFull','resourcePidsFull') THEN RETURN; END IF;
  IF reason NOT IN ('resourceWorkspaceQueueFull','resourceGlobalQueueFull') THEN
    SELECT * INTO run FROM workbench_usage.execution(kind,target);
    IF NOT FOUND THEN RETURN; END IF;
    kind := run.run_type;
    target := run.run_id;
  END IF;
  INSERT INTO workbench_resource.denials(workspace_id,kind,id,error) VALUES(ws,kind,target,reason)
    ON CONFLICT ON CONSTRAINT denials_pkey DO NOTHING;
END $$;

CREATE FUNCTION workbench_admin.resource_policy(session_token text,target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF target IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN NULL; END IF;
  RETURN (SELECT jsonb_build_object('version',w.version,'platformVersion',p.version,
    'platform',workbench_resource.effective(NULL),'limits',CASE WHEN target IS NULL THEN p.limits ELSE coalesce(w.limits,'{}') END,
    'effective',workbench_resource.effective(target),'usage',workbench_resource.occupancy(target),
    'recent', (SELECT coalesce(jsonb_agg(to_jsonb(history) ORDER BY history.at DESC),'[]') FROM (
      SELECT id,"workspaceId",kind,error,max(at) AS at FROM (
        SELECT id,workspace_id AS "workspaceId",kind,error,at FROM workbench_resource.denials
          WHERE target IS NULL OR workspace_id=target
        UNION ALL
        SELECT id,workspace_id,'chat',error,created_at FROM public.p1_runs
          WHERE (target IS NULL OR workspace_id=target) AND error='timeout'
            AND NOT EXISTS (SELECT FROM public.p2_runs WHERE execution_id=p1_runs.id)
        UNION ALL
        SELECT id,workspace_id,'automation',error,coalesce(finished_at,created_at) FROM public.p2_runs
          WHERE (target IS NULL OR workspace_id=target)
            AND error IN ('resourceStorageFull','timeout','resourceMemoryFull','resourceWorkspaceQueueFull','resourceGlobalQueueFull')
      ) events GROUP BY id,"workspaceId",kind,error ORDER BY at DESC LIMIT 10
    ) history))
    FROM workbench_resource.policies p LEFT JOIN workbench_resource.policies w ON w.workspace_id=target
    WHERE p.workspace_id IS NULL);
END $$;

CREATE FUNCTION workbench_admin.save_resource_policy(session_token text,target uuid,expected uuid,expected_platform uuid,
  policy jsonb,note text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; active workbench_resource.policies; platform_version uuid; next_version uuid;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' OR note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN
    RETURN '{"error":"invalidResourcePolicy"}'; END IF;
  IF EXISTS (
    SELECT FROM jsonb_each(policy) v LEFT JOIN (VALUES
      ('queue',1,1000::bigint),('globalQueue',1,10000),('concurrency',1,32),('globalConcurrency',1,64),
      ('chatSeconds',1,900),('automationSeconds',1,180),('cpuMillis',100,8000),('memoryMiB',64,8192),('pids',16,1024),
      ('storageBytes',0,1099511627776)
    ) AS bounds(key,minimum,maximum) USING(key)
    WHERE bounds.key IS NULL OR (target IS NOT NULL AND key IN ('globalQueue','globalConcurrency'))
      OR CASE WHEN jsonb_typeof(value)='number' AND value::text ~ '^[0-9]{1,13}$'
        THEN (value::text)::bigint NOT BETWEEN minimum AND maximum ELSE true END
  ) THEN RETURN '{"error":"invalidResourcePolicy"}'; END IF;
  IF target IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN '{"error":"notFound"}'; END IF;
  PERFORM pg_advisory_xact_lock(421807);
  IF target IS NULL THEN
    PERFORM pg_advisory_xact_lock(421809);
  ELSE
    PERFORM pg_advisory_xact_lock_shared(421809);
    PERFORM pg_advisory_xact_lock(hashtextextended(target::text,421809));
  END IF;
  SELECT * INTO active FROM workbench_resource.policies WHERE workspace_id IS NOT DISTINCT FROM target;
  SELECT version INTO platform_version FROM workbench_resource.policies WHERE workspace_id IS NULL;
  IF (target IS NOT NULL AND active.version IS DISTINCT FROM expected) OR platform_version IS DISTINCT FROM expected_platform
    THEN RETURN '{"error":"staleResourcePolicy"}'; END IF;
  IF coalesce(active.limits,'{}')=policy THEN RETURN jsonb_build_object('version',active.version); END IF;
  INSERT INTO workbench_resource.policies(workspace_id,limits) VALUES(target,policy)
    ON CONFLICT(workspace_id) DO UPDATE SET limits=excluded.limits,version=excluded.version RETURNING version INTO next_version;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'resource_policy',note,
      jsonb_build_object('before',coalesce(active.limits,'{}'),'after',policy,'afterVersion',next_version),'succeeded');
  RETURN jsonb_build_object('version',next_version);
END $$;

REVOKE EXECUTE ON FUNCTION workbench_scope.resource_limits(),workbench_scope.admit_queue(),
  workbench_scope.reserve_run_resource(text,uuid), workbench_scope.release_chat_resource(uuid),
  workbench_scope.deferred_automations(),workbench_scope.record_resource_denial(text,uuid,text), workbench_admin.resource_policy(text,uuid),
  workbench_admin.save_resource_policy(text,uuid,uuid,uuid,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.resource_limits(),workbench_scope.admit_queue(),
  workbench_scope.record_resource_denial(text,uuid,text) TO workbench_web,workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.reserve_run_resource(text,uuid),workbench_scope.release_chat_resource(uuid),
  workbench_scope.deferred_automations() TO workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_admin.resource_policy(text,uuid),
  workbench_admin.save_resource_policy(text,uuid,uuid,uuid,jsonb,text) TO workbench_web;
