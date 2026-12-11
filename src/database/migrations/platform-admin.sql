CREATE SCHEMA workbench_admin;
REVOKE ALL ON SCHEMA workbench_admin FROM PUBLIC;

GRANT SELECT ON admin_user, admin_account TO workbench_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_session, admin_rate_limit TO workbench_web;

CREATE TABLE workbench_admin.audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id text NOT NULL,
  operator_email text NOT NULL,
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  action text NOT NULL,
  reason text NOT NULL,
  change_summary jsonb NOT NULL,
  result text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX admin_audit_recent ON workbench_admin.audit(created_at DESC, id DESC);
CREATE INDEX admin_audit_workspace ON workbench_admin.audit(workspace_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX admin_audit_run_action ON workbench_admin.audit(run_id, action);
CREATE INDEX admin_chat_runs_recent ON p1_runs(workspace_id, created_at DESC, id DESC);

CREATE FUNCTION workbench_admin.require_operator(session_token text)
RETURNS TABLE(operator_id text, email text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
BEGIN
  RETURN QUERY SELECT u.id::text, u.email::text FROM public.admin_user u
    JOIN public.admin_session s ON s."userId" = u.id
    WHERE s.token = session_token AND s."expiresAt" > now();
  IF NOT FOUND THEN RAISE insufficient_privilege USING MESSAGE = 'Administrator session required'; END IF;
END $$;

CREATE FUNCTION workbench_admin.workspaces(session_token text, search_term text, target uuid, page_offset integer)
RETURNS TABLE(id uuid, email text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT w.id, u.email::text FROM public.p1_workspaces w
    JOIN public."user" u ON u.id = w.user_id
    WHERE (target IS NULL OR w.id = target)
      AND (search_term = '' OR strpos(lower(u.email), lower(search_term)) > 0)
    ORDER BY lower(u.email), w.id LIMIT 31 OFFSET page_offset;
END $$;

CREATE FUNCTION workbench_admin.runs(session_token text, workspace uuid, target uuid, page_offset integer)
RETURNS TABLE(id uuid, kind text, "sourceId" uuid, model text, status text, diagnostic text,
  "canCancel" boolean, "approvalId" text, "toolCallId" text, "approvalOutcome" text,
  "createdAt" timestamptz, "startedAt" timestamptz, "finishedAt" timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY
    WITH recent AS (
      SELECT r.id, 'chat'::text AS kind, r.session_id AS source_id, r.model, r.status, r.created_at,
        NULL::timestamptz AS started_at, NULL::timestamptz AS finished_at,
        r.id AS execution_id, r.error, r.cancel_requested
      FROM public.p1_runs r WHERE r.workspace_id = workspace AND (target IS NULL OR r.id = target)
        AND NOT EXISTS (SELECT FROM public.p2_runs a WHERE a.execution_id = r.id)
      UNION ALL
      SELECT r.id, 'automation'::text, r.task_id, r.model, r.status, r.created_at, r.started_at, r.finished_at,
        r.execution_id, r.error, r.cancel_requested
      FROM public.p2_runs r WHERE r.workspace_id = workspace AND (target IS NULL OR r.id = target)
      ORDER BY 6 DESC, 1 DESC, 2 LIMIT 31 OFFSET page_offset
    )
    SELECT recent.id, recent.kind, recent.source_id, recent.model, recent.status,
      CASE
        WHEN recent.error = 'approvalOutcomeUnknown' THEN 'approvalOutcomeUnknown'
        WHEN c.status='running' AND c.approval_revoked AND NOT c.approval_executing THEN 'toolDisabled'
        WHEN (recent.cancel_requested OR c.cancel_requested) AND recent.status IN ('queued', 'running', 'publishing') THEN 'cancelling'
        WHEN c.approval IS NOT NULL AND c.approval_decision IS NULL THEN 'waitingApproval'
        WHEN c.approval_decision = 'reject' THEN 'approvalRejected'
        WHEN c.approval_decision = 'approve' OR c.approval_resume IS NOT NULL THEN 'resuming'
        WHEN c.artifact_delivery IS NOT NULL THEN 'publishing'
        WHEN recent.error IN ('stopped', 'interrupted', 'approvalRejected', 'approvalExpired',
          'chatSandboxUnavailable', 'chatSandboxQuotaExceeded', 'artifactDeliveryExpired', 'toolDisabled', 'workDirectoryMissing') THEN recent.error
        WHEN recent.status = 'failed' THEN 'failed'
        ELSE NULL
      END,
      coalesce(recent.kind = 'chat' AND c.status = 'queued' AND NOT c.cancel_requested, false),
      approval.approval_id, approval.call_id, outcome.value,
      recent.created_at, recent.started_at, recent.finished_at
    FROM recent LEFT JOIN public.p1_runs c ON c.id = recent.execution_id
    LEFT JOIN LATERAL (
      SELECT e.payload #>> '{approval,id}' AS approval_id,
        CASE WHEN e.payload #>> '{approval,callId}' ~ '^[a-zA-Z0-9_-]{1,128}$'
          THEN e.payload #>> '{approval,callId}' END AS call_id
      FROM public.p1_events e WHERE e.run_id = c.id AND e.payload #>> '{approval,id}' IS NOT NULL
      ORDER BY e.seq DESC LIMIT 1
    ) approval ON true
    LEFT JOIN LATERAL (
      SELECT e.payload->>'approvalOutcome' AS value FROM public.p1_events e
      WHERE e.run_id = c.id AND e.payload->>'approvalId' = approval.approval_id
        AND e.payload->>'approvalOutcome' IN ('executed', 'unknown', 'rejected', 'expired', 'cancelled', 'changed', 'failed', 'disabled')
      ORDER BY e.seq DESC LIMIT 1
    ) outcome ON true
    ORDER BY recent.created_at DESC, recent.id DESC, recent.kind;
END $$;

CREATE FUNCTION workbench_admin.audit_entries(session_token text, workspace uuid, target uuid, page_offset integer)
RETURNS TABLE(id uuid, "operatorId" text, "operatorEmail" text, "workspaceId" uuid, "runId" uuid,
  action text, reason text, "changeSummary" jsonb, result text, "createdAt" timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT a.id, a.operator_id, a.operator_email, a.workspace_id, a.run_id,
    a.action, a.reason, a.change_summary, a.result, a.created_at
  FROM workbench_admin.audit a
  WHERE (workspace IS NULL OR a.workspace_id = workspace) AND (target IS NULL OR a.run_id = target)
  ORDER BY a.created_at DESC, a.id DESC LIMIT 31 OFFSET page_offset;
END $$;

CREATE FUNCTION workbench_admin.cancel_queued_chat(session_token text, workspace uuid, target uuid, note text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE operator record; run record; next_seq integer;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF note IS NULL OR length(note) NOT BETWEEN 1 AND 500 OR note !~ '[^[:space:]]' OR note ~ '[[:cntrl:]]' THEN
    RETURN 'invalidReason';
  END IF;

  SELECT r.session_id, r.status, r.cancel_requested INTO run FROM public.p1_runs r
    WHERE r.id = target AND r.workspace_id = workspace
      AND NOT EXISTS (SELECT FROM public.p2_runs a WHERE a.execution_id = r.id) FOR UPDATE;
  IF NOT FOUND THEN RETURN 'notFound'; END IF;
  IF EXISTS (SELECT FROM workbench_admin.audit a
    WHERE a.run_id = target AND a.workspace_id = workspace AND a.action = 'cancelQueuedChat') THEN
    RETURN 'alreadyCancelled';
  END IF;

  -- Match the Worker's lock order and refuse claims that have already left its row transaction.
  IF run.status <> 'queued' OR run.cancel_requested
    OR NOT pg_try_advisory_xact_lock(hashtextextended(run.session_id::text, 1571)) THEN
    RETURN 'runNotQueued';
  END IF;

  UPDATE public.p1_runs SET status = 'cancelled', error = 'stopped', cancel_requested = true, seq = seq + 1
    WHERE id = target AND workspace_id = workspace RETURNING seq INTO next_seq;
  INSERT INTO public.p1_events(run_id, workspace_id, seq, payload)
    VALUES (target, workspace, next_seq, '{"status":"cancelled","error":"stopped"}'::jsonb);
  INSERT INTO workbench_admin.audit(operator_id, operator_email, workspace_id, run_id, action, reason, change_summary, result)
    VALUES (operator.operator_id, operator.email, workspace, target, 'cancelQueuedChat', note,
      '{"before":{"status":"queued"},"after":{"status":"cancelled"}}'::jsonb, 'succeeded');
  RETURN 'cancelled';
END $$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workbench_admin FROM PUBLIC;
GRANT USAGE ON SCHEMA workbench_admin TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_admin.workspaces(text,text,uuid,integer),
  workbench_admin.runs(text,uuid,uuid,integer), workbench_admin.audit_entries(text,uuid,uuid,integer),
  workbench_admin.cancel_queued_chat(text,uuid,uuid,text) TO workbench_web;
