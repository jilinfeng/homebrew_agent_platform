CREATE SCHEMA workbench_ops;
REVOKE ALL ON SCHEMA workbench_ops FROM PUBLIC;

ALTER TABLE public.p1_events ADD COLUMN recorded_at timestamptz;
ALTER TABLE public.p1_events ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();
ALTER TABLE public.p2_tasks ADD COLUMN ops_paused boolean NOT NULL DEFAULT false;

CREATE TABLE workbench_ops.workers (
  id uuid PRIMARY KEY,
  seen_at timestamptz NOT NULL,
  stopped boolean NOT NULL DEFAULT false
);
CREATE TABLE workbench_ops.connector_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  connector text NOT NULL,
  ok boolean NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ops_connector_recent ON workbench_ops.connector_observations(seen_at,workspace_id,connector);
CREATE TABLE workbench_ops.host_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES public.p1_runs(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  result text
);
CREATE UNIQUE INDEX ops_pending_host_action ON workbench_ops.host_actions(run_id) WHERE finished_at IS NULL;
CREATE TABLE workbench_ops.evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('backup','restore','evaluation')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  report jsonb NOT NULL CHECK (jsonb_typeof(report)='object')
);

CREATE VIEW workbench_ops.runs AS
  SELECT c.id,c.workspace_id,'chat'::text AS kind,c.session_id AS source_id,c.id AS execution_id,
    c.model,c.status,c.error,c.created_at,NULL::timestamptz AS started_at,NULL::timestamptz AS finished_at,
    c.cancel_requested
  FROM public.p1_runs c WHERE NOT EXISTS (SELECT FROM public.p2_runs a WHERE a.execution_id=c.id)
  UNION ALL
  SELECT a.id,a.workspace_id,'automation',a.task_id,a.execution_id,a.model,a.status,a.error,a.created_at,a.started_at,
    a.finished_at,a.cancel_requested FROM public.p2_runs a;

CREATE FUNCTION workbench_scope.ops_worker_heartbeat(worker uuid, stopping boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  INSERT INTO workbench_ops.workers VALUES(worker,clock_timestamp(),stopping)
    ON CONFLICT(id) DO UPDATE SET seen_at=excluded.seen_at,stopped=excluded.stopped;
$$;

CREATE FUNCTION workbench_scope.observe_connector(name text, succeeded boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  INSERT INTO workbench_ops.connector_observations(workspace_id,connector,ok)
    SELECT workbench_scope.workspace(),name,succeeded
    WHERE workbench_scope.workspace() IS NOT NULL AND name IN ('qwen','deepseek','glm','context7');
$$;

CREATE VIEW workbench_ops.connector_attempts AS
  SELECT workspace_id,connector,ok,seen_at,id::text AS evidence_id
    FROM workbench_ops.connector_observations WHERE seen_at>=now()-interval '10 minutes'
  UNION ALL
  SELECT n.workspace_id,'feishu',a.status='sent',a.finished_at,n.id::text||'/'||a.attempt::text
    FROM public.p5_notification_attempts a JOIN public.p5_notifications n ON n.id=a.notification_id
    LEFT JOIN public.p5_feishu_credentials f ON f.workspace_id=n.workspace_id
    WHERE a.finished_at>=now()-interval '10 minutes' AND a.status IN ('sent','failed','retrying','unknown')
      AND f.enabled AND f.revision=n.destination_revision;

CREATE FUNCTION workbench_ops.health() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH queue AS (
    SELECT r.id,r.workspace_id,r.kind,coalesce(approved.at,r.created_at) AS waiting_since
    FROM workbench_ops.runs r
    LEFT JOIN public.p1_runs c ON c.id=r.execution_id
    LEFT JOIN LATERAL (
      SELECT coalesce(e.recorded_at,now()) AS at FROM public.p1_events e
      WHERE c.status='running' AND c.approval_decision='approve' AND NOT c.approval_executing AND NOT c.approval_revoked
        AND (c.approval->>'expiresAt')::timestamptz>now() AND e.run_id=c.id
        AND e.payload->>'approvalId'=c.approval->>'id' AND e.payload->>'approvalDecision'='approve'
      ORDER BY e.seq DESC LIMIT 1
    ) approved ON true
    WHERE NOT r.cancel_requested AND NOT coalesce(c.cancel_requested,false)
      AND (r.status='queued' OR c.status='queued' OR approved.at IS NOT NULL)
      AND NOT coalesce(c.resource_active,false)
    ORDER BY waiting_since,r.id LIMIT 1
  ), ranked AS (
    SELECT *,row_number() OVER (PARTITION BY workspace_id,connector ORDER BY seen_at DESC,evidence_id DESC) AS rank
      FROM workbench_ops.connector_attempts
  ), observations AS (
    SELECT workspace_id,connector,count(*) AS observations,max(seen_at) AS last_attempt_at,
      count(*)=3 AND bool_and(NOT ok) AS failing
    FROM ranked WHERE rank<=3 GROUP BY workspace_id,connector
  ), bindings AS (
    SELECT workspace_id,model AS connector,enabled FROM public.p5_model_credentials
    UNION ALL SELECT workspace_id,'context7',enabled FROM public.p3_context7 WHERE credential IS NOT NULL
    UNION ALL SELECT workspace_id,'feishu',enabled FROM public.p5_feishu_credentials
  ), connectors AS (
    SELECT workspace_id AS "workspaceId",connector,b.enabled,o.last_attempt_at AS "lastAttemptAt",
      coalesce(o.observations,0) AS observations,coalesce(b.enabled,true) AND coalesce(o.failing,false) AS failing
    FROM bindings b FULL JOIN observations o USING(workspace_id,connector)
  ), recent_terminal AS (
    SELECT count(*) FILTER (WHERE status='failed') AS failures,count(*) FILTER (WHERE error='timeout') AS timeouts
    FROM workbench_ops.runs WHERE status='failed' AND coalesce(finished_at,created_at)>=now()-interval '24 hours'
  )
  SELECT jsonb_build_object(
    'workers',(SELECT coalesce(jsonb_agg(to_jsonb(w) ORDER BY w.seen_at DESC),'[]') FROM
      (SELECT id,seen_at,stopped,NOT stopped AND seen_at>=now()-interval '60 seconds' AS online
       FROM workbench_ops.workers ORDER BY seen_at DESC LIMIT 30) w),
    'onlineWorkers',(SELECT count(*) FROM workbench_ops.workers WHERE NOT stopped AND seen_at>=now()-interval '60 seconds'),
    'staleWorkers',(SELECT coalesce(jsonb_agg(id),'[]') FROM workbench_ops.workers WHERE NOT stopped
      AND seen_at<now()-interval '60 seconds' AND seen_at>=now()-interval '24 hours'),
    'oldestQueue',(SELECT to_jsonb(q) FROM (SELECT id,workspace_id AS "workspaceId",kind,waiting_since AS "waitingSince",
      greatest(0,extract(epoch FROM (now()-waiting_since))::int) AS seconds FROM queue) q),
    'failures',t.failures,'timeouts',t.timeouts,
    'sandboxActive',(SELECT count(*) FROM public.p5_chat_sandbox_slots WHERE active),
    'sandboxOrphans',(SELECT count(*) FROM public.p5_chat_sandbox_slots s JOIN public.p1_runs c ON c.id=s.run_id
      WHERE c.status IN ('completed','failed','cancelled')),
    'connectors',(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.failing DESC,c."lastAttemptAt" DESC NULLS LAST,c."workspaceId",c.connector),'[]') FROM connectors c),
    'backup',(SELECT report||jsonb_build_object('recordedAt',recorded_at) FROM workbench_ops.evidence WHERE kind='backup' ORDER BY recorded_at DESC LIMIT 1),
    'restore',(SELECT report||jsonb_build_object('recordedAt',recorded_at) FROM workbench_ops.evidence WHERE kind='restore' ORDER BY recorded_at DESC LIMIT 1))
  FROM recent_terminal t;
$$;

CREATE FUNCTION workbench_scope.ops_health() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT workbench_ops.health() $$;

CREATE FUNCTION workbench_scope.ops_prune() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  DELETE FROM workbench_ops.workers WHERE seen_at < now()-interval '7 days';
  DELETE FROM workbench_ops.connector_observations WHERE seen_at < now()-interval '7 days';
$$;

CREATE FUNCTION workbench_admin.ops_health(session_token text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN workbench_ops.health();
END $$;

CREATE FUNCTION workbench_admin.ops_runs(session_token text, workspace uuid, target uuid, run_kind text, run_status text, page_offset integer)
RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT jsonb_build_object('id',r.id,'workspaceId',r.workspace_id,'kind',r.kind,'status',r.status,
    'model',r.model,'createdAt',r.created_at,'cancelling',r.cancel_requested OR coalesce(c.cancel_requested,false),
    'waitingApproval',c.approval IS NOT NULL AND c.approval_decision IS NULL)
    FROM workbench_ops.runs r LEFT JOIN public.p1_runs c ON c.id=r.execution_id
    WHERE (workspace IS NULL OR r.workspace_id=workspace) AND (target IS NULL OR r.id=target)
      AND (run_kind IS NULL OR r.kind=run_kind) AND (run_status IS NULL OR r.status=run_status)
    ORDER BY r.created_at DESC,r.id DESC,r.kind LIMIT 31 OFFSET page_offset;
END $$;

CREATE FUNCTION workbench_ops.chat_delivery_available(delivery jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(jsonb_path_exists(delivery,'strict $.files[0]'::jsonpath,'{}',true),false)
    AND CASE WHEN jsonb_typeof(delivery->'expiresAt')='number'
      THEN (delivery->>'expiresAt')::numeric > extract(epoch FROM now())*1000 ELSE true END
$$;

CREATE FUNCTION workbench_admin.ops_timeline(session_token text, workspace uuid, run_kind text, target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE run workbench_ops.runs; current_chat public.p1_runs; result jsonb;
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  SELECT * INTO run FROM workbench_ops.runs r WHERE r.workspace_id=workspace AND r.kind=run_kind AND r.id=target;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO current_chat FROM public.p1_runs WHERE id=run.execution_id;
  WITH entries AS (
    SELECT run.created_at AS at,0 AS ord,'created'::text AS event,jsonb_build_object('model',run.model) AS detail
    UNION ALL SELECT run.started_at,0,'started','{}' FROM (SELECT 1) x WHERE run.started_at IS NOT NULL
    UNION ALL
    SELECT coalesce(e.recorded_at,run.created_at),e.seq,'chatEvent',jsonb_strip_nulls(jsonb_build_object(
      'status',CASE WHEN e.payload->>'status' IN ('running','completed','failed','cancelled') THEN e.payload->>'status' END,
      'approval',CASE WHEN e.payload#>>'{approval,id}' ~ '^[0-9a-f-]{36}$' THEN e.payload#>>'{approval,id}' END,
      'decision',CASE WHEN e.payload->>'approvalDecision' IN ('approve','reject') THEN e.payload->>'approvalDecision' END,
      'outcome',CASE WHEN e.payload->>'approvalOutcome' IN ('executed','unknown','rejected','expired','cancelled','changed','failed','disabled') THEN e.payload->>'approvalOutcome' END))
    FROM public.p1_events e WHERE e.run_id=run.execution_id
      AND e.payload ?| ARRAY['status','approval','approvalDecision','approvalOutcome']
    UNION ALL
    SELECT l.created_at,0,'usage',jsonb_strip_nulls(jsonb_build_object('metric',l.metric,'model',l.model,
      'tool',CASE WHEN l.tool ~ '^[a-zA-Z0-9_:-]{1,128}$' THEN l.tool END,'state',l.state,'tokens',l.charged_tokens,
      'quality',l.quality))
    FROM workbench_usage.ledger l WHERE l.workspace_id=workspace AND l.run_type=run_kind AND l.run_id=target
    UNION ALL
    SELECT a.created_at,0,'artifact',jsonb_build_object('id',a.id,'format',a.format,'size',a.size)
    FROM public.artifacts a WHERE a.workspace_id=workspace AND (a.run_id=run.execution_id OR
      (run_kind='automation' AND a.automation_run_id=target))
    UNION ALL
    SELECT n.created_at,0,'notification',jsonb_build_object('status',n.status,'attempts',n.attempts,'event',n.event_type)
    FROM public.p5_notifications n WHERE n.workspace_id=workspace AND n.kind=run_kind AND n.run_id=target
    UNION ALL
    SELECT a.created_at,0,'operation',jsonb_build_object('action',a.action,'result',a.result)
    FROM workbench_admin.audit a WHERE a.workspace_id=workspace AND a.run_id=target
    UNION ALL SELECT run.finished_at,0,'finished',jsonb_build_object('status',run.status) WHERE run.finished_at IS NOT NULL
  )
  SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.at,e.ord,e.event,e.detail),'[]') INTO result FROM (
    SELECT * FROM entries ORDER BY at DESC,ord DESC,event,detail LIMIT 200
  ) e;
  RETURN jsonb_build_object('events',result,'opsPaused',
    (SELECT t.ops_paused FROM public.p2_tasks t WHERE t.id=run.source_id AND t.workspace_id=workspace AND t.kind IN ('once','cron') AND t.status<>'finished'),
    'canCancel',run.status IN ('queued','running','publishing') AND NOT run.cancel_requested AND NOT coalesce(current_chat.cancel_requested,false),
    'canRetry',run.status='failed' AND run.error IN ('publishFailed','resourceStorageFull') AND
      (workbench_ops.chat_delivery_available(current_chat.artifact_delivery) OR (run.kind='automation' AND EXISTS (
        SELECT FROM public.p2_runs WHERE id=target AND execution_id IS NULL
          AND jsonb_path_exists(artifact_delivery,'strict $[0]'::jsonpath,'{}',true)))),
    'canReview',run.error='approvalOutcomeUnknown' OR EXISTS (SELECT FROM public.p5_notifications n
      WHERE n.workspace_id=workspace AND n.kind=run_kind AND n.run_id=target AND n.status='unknown'),
    'lastError',CASE WHEN run.error IN ('timeout','interrupted','stopped','approvalOutcomeUnknown','publishFailed',
       'resourceStorageFull','artifactDeliveryExpired','toolDisabled','schedulePaused','scriptFailed','scriptUnavailable',
       'chatSandboxUnavailable','resourceWorkspaceQueueFull','resourceGlobalQueueFull','deliveryFailed') THEN run.error END,
    'canReclaim',current_chat.status IN ('completed','failed','cancelled') AND EXISTS (
      SELECT FROM public.p5_chat_sandbox_slots WHERE run_id=run.execution_id),
    'reclaim',(SELECT jsonb_build_object('result',h.result,'requestedAt',h.requested_at,'finishedAt',h.finished_at)
      FROM workbench_ops.host_actions h WHERE h.run_id=run.execution_id ORDER BY h.requested_at DESC LIMIT 1));
END $$;

CREATE OR REPLACE FUNCTION workbench_scope.task_candidates(task_kind text, cutoff timestamptz, target uuid DEFAULT NULL)
RETURNS TABLE(id uuid, workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT id,workspace_id FROM public.p2_tasks
  WHERE status='active' AND NOT ops_paused AND kind=task_kind AND (
    (task_kind='cron' AND cron_after<cutoff) OR
    (task_kind='once' AND ((target IS NULL AND fire_at<cutoff) OR id=target)))
  ORDER BY fire_at,id LIMIT CASE WHEN task_kind='once' AND target IS NULL THEN 50 END
$$;

CREATE FUNCTION workbench_admin.operate(session_token text, workspace uuid, run_kind text, target uuid, operation text, note text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; run workbench_ops.runs; c public.p1_runs; task public.p2_tasks; a public.p2_runs; outcome text; host_action_id uuid;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN RETURN 'invalidReason'; END IF;
  SELECT * INTO run FROM workbench_ops.runs r WHERE r.workspace_id=workspace AND r.kind=run_kind AND r.id=target;
  IF NOT FOUND THEN RETURN 'notFound'; END IF;

  IF operation IN ('pauseSchedule','resumeSchedule') THEN
    SELECT * INTO task FROM public.p2_tasks WHERE id=run.source_id AND workspace_id=workspace FOR UPDATE;
    IF run.kind<>'automation' OR NOT FOUND OR task.kind='manual' OR task.status='finished' THEN RETURN 'operationConflict'; END IF;
    IF task.ops_paused=(operation='pauseSchedule') THEN RETURN 'ok'; END IF;
    UPDATE public.p2_tasks SET ops_paused=(operation='pauseSchedule'),
      cron_after=CASE WHEN operation='resumeSchedule' THEN clock_timestamp() ELSE cron_after END WHERE id=task.id;
    IF operation='resumeSchedule' AND task.status='active' AND task.kind='once' AND task.fire_at<=clock_timestamp() THEN
      INSERT INTO public.p2_runs(id,workspace_id,task_id,title,topic,model,source,scheduled_for,status,error,finished_at,skill_version_id)
        VALUES(gen_random_uuid(),workspace,task.id,task.title,task.topic,task.model,'once',task.fire_at,
          'skipped','schedulePaused',clock_timestamp(),task.skill_version_id);
      UPDATE public.p2_tasks SET status='finished',revision=revision+1 WHERE id=task.id;
    END IF;
  ELSE
    -- The chat Worker finishes delegated automations in this lock order.
    IF run.execution_id IS NOT NULL THEN
      SELECT * INTO c FROM public.p1_runs WHERE id=run.execution_id AND workspace_id=workspace FOR UPDATE;
    END IF;
    IF run.kind='automation' THEN
      SELECT * INTO a FROM public.p2_runs WHERE id=target AND workspace_id=workspace FOR UPDATE;
      IF a.id IS NULL OR a.execution_id IS DISTINCT FROM run.execution_id THEN RETURN 'operationConflict'; END IF;
      run.status:=a.status;
      run.error:=a.error;
      run.cancel_requested:=a.cancel_requested;
    ELSE
      IF c.id IS NULL THEN RETURN 'notFound'; END IF;
      run.status:=c.status;
      run.error:=c.error;
      run.cancel_requested:=c.cancel_requested;
    END IF;
    CASE operation
      WHEN 'cancelRun' THEN
        IF run.cancel_requested OR coalesce(c.cancel_requested,false) OR run.status='cancelled' THEN RETURN 'ok'; END IF;
        IF run.status NOT IN ('queued','running','publishing') THEN RETURN 'operationConflict'; END IF;
        IF run.kind='chat' AND c.status='queued' THEN
          outcome:=workbench_admin.cancel_queued_chat(session_token,workspace,target,note);
          RETURN CASE WHEN outcome IN ('cancelled','alreadyCancelled') THEN 'ok' ELSE 'operationConflict' END;
        ELSIF c.id IS NOT NULL THEN
          UPDATE public.p1_runs SET cancel_requested=true WHERE id=c.id AND status IN ('queued','running');
          IF NOT FOUND THEN RETURN 'operationConflict'; END IF;
        ELSIF a.status='queued' THEN
          UPDATE public.p2_runs SET status='cancelled',error='stopped',cancel_requested=true,finished_at=clock_timestamp() WHERE id=a.id;
        ELSE
          UPDATE public.p2_runs SET cancel_requested=true WHERE id=a.id;
        END IF;
      WHEN 'retryDelivery' THEN
        IF run.status<>'failed' OR run.error NOT IN ('publishFailed','resourceStorageFull') THEN RETURN 'operationConflict'; END IF;
        IF c.id IS NOT NULL THEN
          IF c.status<>'failed' OR NOT workbench_ops.chat_delivery_available(c.artifact_delivery)
             OR NOT pg_try_advisory_xact_lock(hashtextextended(c.session_id::text,1571))
             OR EXISTS (SELECT FROM public.p1_runs r WHERE r.session_id=c.session_id AND r.status IN ('queued','running')) THEN
            RETURN 'operationConflict';
          END IF;
          BEGIN
            UPDATE public.p1_runs SET status='running',error=NULL,resource_active=false,artifact_delivery=
              CASE WHEN EXISTS (SELECT FROM public.p1_runs r WHERE r.session_id=c.session_id
                AND (r.created_at,r.id)>(c.created_at,c.id))
                THEN c.artifact_delivery-'sessionFile' ELSE c.artifact_delivery END WHERE id=c.id;
          EXCEPTION WHEN unique_violation THEN
            RETURN 'operationConflict';
          END;
          IF run.kind='automation' THEN
            UPDATE public.p2_runs SET status='running',error=NULL,finished_at=NULL WHERE id=a.id;
          END IF;
        ELSE
          IF NOT coalesce(jsonb_path_exists(a.artifact_delivery,'strict $[0]'::jsonpath,'{}',true),false) THEN
            RETURN 'operationConflict';
          END IF;
          UPDATE public.p2_runs SET status='publishing',error=NULL,finished_at=NULL,resource_active=false,resource_deferred=true WHERE id=a.id;
        END IF;
      WHEN 'reviewApplied', 'reviewNotApplied' THEN
        IF NOT (run.error IS NOT DISTINCT FROM 'approvalOutcomeUnknown' OR EXISTS (
          SELECT FROM public.p5_notifications n WHERE n.workspace_id=workspace AND n.kind=run_kind AND n.run_id=target AND n.status='unknown'
        )) THEN RETURN 'operationConflict'; END IF;
      WHEN 'reclaimSandbox' THEN
        IF c.id IS NULL OR c.status NOT IN ('completed','failed','cancelled') OR
          NOT EXISTS (SELECT FROM public.p5_chat_sandbox_slots WHERE run_id=c.id AND workspace_id=workspace) THEN
          RETURN 'operationConflict';
        END IF;
        INSERT INTO workbench_ops.host_actions(run_id,workspace_id) VALUES(c.id,workspace)
          ON CONFLICT(run_id) WHERE finished_at IS NULL DO NOTHING RETURNING id INTO host_action_id;
        IF NOT FOUND THEN RETURN 'ok'; END IF;
      ELSE RETURN 'operationConflict';
    END CASE;
  END IF;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,run_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,workspace,target,operation,note,
      jsonb_strip_nulls(jsonb_build_object('kind',run_kind,'taskId',task.id,'executionId',c.id,'previousStatus',run.status,'previousSchedulePaused',task.ops_paused,'hostActionId',host_action_id)),
      CASE WHEN operation='reclaimSandbox' THEN 'requested' ELSE 'succeeded' END);
  RETURN 'ok';
END $$;

DROP INDEX workbench_admin.admin_audit_run_action;
CREATE UNIQUE INDEX admin_audit_queued_cancel ON workbench_admin.audit(run_id) WHERE action='cancelQueuedChat';

CREATE FUNCTION workbench_scope.ops_host_action()
RETURNS TABLE(id uuid,run_id uuid,workspace_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT h.id,h.run_id,h.workspace_id FROM workbench_ops.host_actions h
    JOIN public.p1_runs c ON c.id=h.run_id
  WHERE h.finished_at IS NULL AND h.next_attempt_at<=clock_timestamp() AND c.status IN ('completed','failed','cancelled')
    AND pg_try_advisory_xact_lock(hashtextextended(c.session_id::text,1571))
  ORDER BY h.requested_at LIMIT 1 FOR UPDATE OF h SKIP LOCKED
$$;

CREATE FUNCTION workbench_scope.ops_finish_host_action(target uuid, success boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH changed AS (
    UPDATE workbench_ops.host_actions SET finished_at=CASE WHEN success THEN clock_timestamp() END,
      result=CASE WHEN success THEN 'reclaimed' ELSE 'retrying' END,
      next_attempt_at=clock_timestamp()+interval '30 seconds'
    WHERE id=target AND workspace_id=workbench_scope.workspace() AND finished_at IS NULL RETURNING id,workspace_id
  )
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,run_id,action,reason,change_summary,result)
    SELECT a.operator_id,a.operator_email,c.workspace_id,a.run_id,'reclaimSandboxResult',a.reason,
      a.change_summary,'succeeded' FROM changed c JOIN workbench_admin.audit a ON a.workspace_id=c.workspace_id
      AND a.action='reclaimSandbox' AND a.change_summary->>'hostActionId'=c.id::text WHERE success;
$$;

CREATE FUNCTION workbench_admin.ops_evaluations(session_token text) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT report||jsonb_build_object('id',id,'recordedAt',recorded_at)
    FROM workbench_ops.evidence WHERE kind='evaluation' ORDER BY recorded_at DESC LIMIT 30;
END $$;

REVOKE EXECUTE ON FUNCTION workbench_scope.ops_worker_heartbeat(uuid,boolean),workbench_scope.observe_connector(text,boolean),
  workbench_scope.ops_health(),workbench_scope.ops_prune(),workbench_scope.ops_host_action(),workbench_scope.ops_finish_host_action(uuid,boolean),
  workbench_admin.ops_health(text),workbench_admin.ops_runs(text,uuid,uuid,text,text,integer),
  workbench_admin.ops_timeline(text,uuid,text,uuid),workbench_admin.operate(text,uuid,text,uuid,text,text),
  workbench_admin.ops_evaluations(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.ops_worker_heartbeat(uuid,boolean),workbench_scope.observe_connector(text,boolean),
  workbench_scope.ops_health(),workbench_scope.ops_prune(),workbench_scope.ops_host_action(),workbench_scope.ops_finish_host_action(uuid,boolean) TO workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_admin.ops_health(text),workbench_admin.ops_runs(text,uuid,uuid,text,text,integer),
  workbench_admin.ops_timeline(text,uuid,text,uuid),workbench_admin.operate(text,uuid,text,uuid,text,text),
  workbench_admin.ops_evaluations(text) TO workbench_web;
