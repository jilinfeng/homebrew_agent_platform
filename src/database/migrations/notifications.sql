CREATE TABLE p5_notification_settings (
  workspace_id uuid PRIMARY KEY REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  approvals boolean NOT NULL DEFAULT true,
  failures boolean NOT NULL DEFAULT true,
  completions boolean NOT NULL DEFAULT false
);

CREATE TABLE p5_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  channel text NOT NULL DEFAULT 'feishu' CHECK (channel = 'feishu'),
  destination_revision uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('chat', 'automation')),
  run_id uuid NOT NULL,
  chat_id uuid,
  execution_id uuid,
  event_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('approval', 'failed', 'completed')),
  approval_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'sending', 'retrying', 'sent', 'failed', 'unknown', 'skipped')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz DEFAULT clock_timestamp(),
  lease_until timestamptz,
  finished_at timestamptz,
  result_code text,
  UNIQUE (workspace_id, channel, event_id)
);
CREATE INDEX notification_ready ON p5_notifications(next_attempt_at, id) WHERE status IN ('pending', 'retrying');
CREATE INDEX notification_lease ON p5_notifications(lease_until) WHERE status = 'sending';
CREATE INDEX notification_history ON p5_notifications(workspace_id, created_at DESC, id DESC);

CREATE TABLE p5_notification_attempts (
  notification_id uuid NOT NULL REFERENCES p5_notifications(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  attempt integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  status text NOT NULL CHECK (status IN ('sending', 'retrying', 'sent', 'failed', 'unknown', 'skipped')),
  result_code text,
  PRIMARY KEY (notification_id, attempt)
);

ALTER TABLE p5_notification_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE p5_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE p5_notification_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY notification_settings_owner ON p5_notification_settings TO workbench_web
  USING (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()))
  WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()));
CREATE POLICY notification_owner ON p5_notifications FOR SELECT TO workbench_web
  USING (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()));
CREATE POLICY notification_attempt_owner ON p5_notification_attempts FOR SELECT TO workbench_web
  USING (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()));
GRANT SELECT, INSERT, UPDATE ON p5_notification_settings TO workbench_web;
GRANT SELECT ON p5_notifications, p5_notification_attempts TO workbench_web;

CREATE SCHEMA workbench_notifications;
REVOKE ALL ON SCHEMA workbench_notifications FROM PUBLIC;

CREATE FUNCTION workbench_notifications.subscribed(target uuid, event_type text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(
    (SELECT CASE event_type WHEN 'approval' THEN approvals WHEN 'failed' THEN failures ELSE completions END
      FROM public.p5_notification_settings WHERE workspace_id=target),
    event_type IN ('approval','failed')
  )
$$;

CREATE FUNCTION workbench_notifications.enqueue(target uuid, run_kind text, run_id uuid, chat_id uuid,
  execution_id uuid, event_type text, approval_id uuid) RETURNS void
LANGUAGE sql SET search_path=pg_catalog AS $$
  INSERT INTO public.p5_notifications(workspace_id, destination_revision, kind, run_id, chat_id,
    execution_id, event_id, event_type, approval_id)
  SELECT target, c.revision, run_kind, run_id, chat_id, execution_id,
    CASE WHEN approval_id IS NOT NULL THEN 'approval/' || approval_id::text
      ELSE run_kind || '/' || run_id::text || '/' || event_type END,
    event_type, approval_id
  FROM public.p5_feishu_credentials c
  WHERE c.workspace_id=target AND c.enabled AND c.ciphertext IS NOT NULL
    AND workbench_notifications.subscribed(target,event_type)
    AND (workbench_config.effective(target)->'capabilities'->>'feishu')::boolean
  ON CONFLICT (workspace_id,channel,event_id) DO NOTHING
$$;

CREATE FUNCTION workbench_notifications.chat_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE event_type text; approval uuid; chat uuid; automation uuid;
BEGIN
  IF NEW.payload #>> '{approval,id}' IS NOT NULL THEN
    event_type := 'approval';
    approval := (NEW.payload #>> '{approval,id}')::uuid;
  ELSIF NEW.payload->>'status' IN ('failed','completed') THEN
    event_type := NEW.payload->>'status';
  ELSE
    RETURN NEW;
  END IF;
  SELECT session_id INTO chat FROM public.p1_runs WHERE id=NEW.run_id AND workspace_id=NEW.workspace_id;
  SELECT id INTO automation FROM public.p2_runs WHERE execution_id=NEW.run_id AND workspace_id=NEW.workspace_id;
  IF automation IS NULL THEN
    PERFORM workbench_notifications.enqueue(NEW.workspace_id,'chat',NEW.run_id,chat,NEW.run_id,event_type,approval);
  ELSIF event_type='approval' THEN
    PERFORM workbench_notifications.enqueue(NEW.workspace_id,'automation',automation,chat,NEW.run_id,event_type,approval);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER notification_chat_event AFTER INSERT ON p1_events FOR EACH ROW
  WHEN (NEW.payload ? 'approval' OR NEW.payload->>'status' IN ('failed','completed'))
  EXECUTE FUNCTION workbench_notifications.chat_event();

CREATE FUNCTION workbench_notifications.automation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE chat uuid;
BEGIN
  SELECT session_id INTO chat FROM public.p1_runs WHERE id=NEW.execution_id AND workspace_id=NEW.workspace_id;
  PERFORM workbench_notifications.enqueue(NEW.workspace_id,'automation',NEW.id,chat,NEW.execution_id,NEW.status,NULL);
  RETURN NEW;
END $$;

CREATE TRIGGER notification_automation_event AFTER UPDATE OF status ON p2_runs FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('failed','completed'))
  EXECUTE FUNCTION workbench_notifications.automation_event();

CREATE TRIGGER notification_automation_admission_failure AFTER INSERT ON p2_runs FOR EACH ROW
  WHEN (NEW.status='failed') EXECUTE FUNCTION workbench_notifications.automation_event();

CREATE FUNCTION workbench_scope.notification_connected() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (SELECT FROM public.p5_feishu_credentials c
    WHERE c.workspace_id=workbench_scope.workspace() AND c.workspace_id=workbench_scope.user_workspace()
      AND c.enabled AND c.ciphertext IS NOT NULL
      AND (workbench_config.effective(c.workspace_id)->'capabilities'->>'feishu')::boolean)
$$;

CREATE FUNCTION workbench_scope.claim_notification() RETURNS SETOF public.p5_notifications
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE delivery public.p5_notifications;
BEGIN
  -- An abandoned in-flight POST has no confirmed result. Never resend it automatically.
  WITH expired AS (
    SELECT id FROM public.p5_notifications WHERE status='sending' AND lease_until <= clock_timestamp()
    ORDER BY lease_until LIMIT 20 FOR UPDATE SKIP LOCKED
  ), uncertain AS (
    UPDATE public.p5_notifications n SET status='unknown', lease_until=NULL, finished_at=clock_timestamp(),
      result_code='workerInterrupted'
    FROM expired e WHERE n.id=e.id RETURNING n.id,n.attempts,n.finished_at
  )
  UPDATE public.p5_notification_attempts a SET status='unknown', finished_at=u.finished_at, result_code='workerInterrupted'
  FROM uncertain u WHERE a.notification_id=u.id AND a.attempt=u.attempts;

  UPDATE public.p5_notifications SET status='sending', attempts=attempts+1, next_attempt_at=NULL,
    lease_until=clock_timestamp()+interval '60 seconds'
  WHERE id=(SELECT id FROM public.p5_notifications WHERE status IN ('pending','retrying') AND next_attempt_at<=clock_timestamp()
    ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING * INTO delivery;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.p5_notification_attempts(notification_id,workspace_id,attempt,status)
    VALUES(delivery.id,delivery.workspace_id,delivery.attempts,'sending');
  RETURN NEXT delivery;
END $$;

CREATE FUNCTION workbench_scope.notification_eligibility(target uuid, attempt_no integer) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE delivery public.p5_notifications;
BEGIN
  SELECT * INTO delivery FROM public.p5_notifications WHERE id=target AND workspace_id=workbench_scope.workspace()
    AND status='sending' AND attempts=attempt_no AND lease_until>now();
  IF NOT FOUND THEN RETURN 'leaseLost'; END IF;
  IF NOT workbench_notifications.subscribed(delivery.workspace_id,delivery.event_type) THEN RETURN 'unsubscribed'; END IF;
  IF delivery.approval_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_runs r
    WHERE r.id=delivery.execution_id AND r.workspace_id=delivery.workspace_id AND r.status='running'
      AND r.approval->>'id'=delivery.approval_id::text AND r.approval_decision IS NULL
      AND NOT r.cancel_requested AND NOT r.approval_revoked AND (r.approval->>'expiresAt')::timestamptz>now())
  THEN RETURN 'approvalSettled'; END IF;
  RETURN 'eligible';
END $$;

CREATE FUNCTION workbench_scope.settle_notification(target uuid, attempt_no integer, outcome text, code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE delivery public.p5_notifications; settled text; finished timestamptz := clock_timestamp();
BEGIN
  IF outcome NOT IN ('retrying','sent','failed','unknown','skipped') OR code IS NULL OR code !~ '^[a-zA-Z0-9_]{1,64}$'
  THEN RETURN false; END IF;
  settled := CASE WHEN outcome='retrying' AND attempt_no>=4 THEN 'failed' ELSE outcome END;
  UPDATE public.p5_notifications SET status=settled, lease_until=NULL, result_code=code,
    next_attempt_at=CASE WHEN settled='retrying' THEN finished+make_interval(secs => 2*power(3,attempt_no-1)) END,
    finished_at=CASE WHEN settled<>'retrying' THEN finished END
  WHERE id=target AND workspace_id=workbench_scope.workspace() AND status='sending'
    AND attempts=attempt_no AND lease_until>finished
  RETURNING * INTO delivery;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.p5_notification_attempts SET status=settled, finished_at=finished, result_code=code
    WHERE notification_id=delivery.id AND attempt=attempt_no;
  RETURN true;
END $$;

CREATE FUNCTION workbench_admin.run_notification_deliveries(session_token text, target uuid, run_kind text, target_run uuid)
RETURNS TABLE(id uuid, event_id text, event_type text, channel text, destination_revision uuid,
  status text, attempts integer, result_code text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT n.id,n.event_id,n.event_type,n.channel,n.destination_revision,n.status,n.attempts,n.result_code,n.created_at
    FROM public.p5_notifications n WHERE n.workspace_id=target AND n.kind=run_kind AND n.run_id=target_run
    ORDER BY n.created_at DESC,n.id DESC LIMIT 100;
END $$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workbench_notifications FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION workbench_admin.run_notification_deliveries(text,uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.run_notification_deliveries(text,uuid,text,uuid) TO workbench_web;
REVOKE EXECUTE ON FUNCTION workbench_scope.notification_connected(),workbench_scope.claim_notification(),
  workbench_scope.notification_eligibility(uuid,integer),workbench_scope.settle_notification(uuid,integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.notification_connected() TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.claim_notification(),workbench_scope.notification_eligibility(uuid,integer),
  workbench_scope.settle_notification(uuid,integer,text,text) TO workbench_worker;
