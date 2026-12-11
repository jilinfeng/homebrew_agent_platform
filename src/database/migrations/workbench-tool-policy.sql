CREATE TABLE p5_disabled_tools (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  tool text NOT NULL CHECK (tool IN ('bash','write','edit','save_workspace_file','write_workspace_file')),
  PRIMARY KEY (workspace_id, tool)
);
ALTER TABLE p5_disabled_tools ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION workbench_scope.chat_candidates()
RETURNS TABLE(session_id uuid, workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.session_id,r.workspace_id FROM public.p1_runs r
  WHERE r.status IN ('queued','running') AND (
    r.approval IS NULL OR r.approval_decision IS NOT NULL OR r.cancel_requested OR r.approval_revoked
    OR (r.approval->>'expiresAt')::timestamptz <= now()
    OR EXISTS (SELECT FROM public.p5_chat_sandbox_slots s WHERE s.run_id=r.id)
  ) ORDER BY r.created_at,r.id
$$;

CREATE OR REPLACE FUNCTION workbench_scope.decide_approval(target uuid, request_id uuid, choice text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE previous text; next_seq integer; workspace uuid := workbench_scope.workspace();
BEGIN
  IF choice IS NULL OR choice NOT IN ('approve','reject') OR workspace IS NULL OR workspace IS DISTINCT FROM workbench_scope.user_workspace() THEN RETURN false; END IF;
  SELECT r.approval_decision INTO previous FROM public.p1_runs r
    WHERE r.id=target AND r.workspace_id=workspace
      AND r.status='running' AND NOT r.cancel_requested AND NOT r.approval_revoked AND r.approval->>'id'=request_id::text
      AND (r.approval->>'expiresAt')::timestamptz > clock_timestamp()
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF previous IS NOT NULL THEN RETURN previous=choice; END IF;
  UPDATE public.p1_runs SET approval_decision=choice, seq=seq+1 WHERE id=target RETURNING seq INTO next_seq;
  INSERT INTO public.p1_events(run_id,workspace_id,seq,payload) VALUES
    (target,workspace,next_seq,jsonb_build_object('approvalId',request_id,'approvalDecision',choice,
     'decidedBy',workbench_scope.actor(),'decidedAt',clock_timestamp()));
  RETURN true;
END $$;

ALTER TABLE workbench_admin.audit ALTER COLUMN run_id DROP NOT NULL;

CREATE FUNCTION workbench_admin.disabled_tools(session_token text, target uuid) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN ARRAY(SELECT key FROM jsonb_each_text(workbench_config.effective(target)->'tools') WHERE value='2' ORDER BY key);
END $$;

CREATE FUNCTION workbench_admin.set_tool_policy(session_token text, target uuid, tool_name text, disabled boolean, reason text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE config jsonb; draft jsonb; rules jsonb; outcome jsonb;
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF tool_name IS NULL OR tool_name NOT IN ('bash','write','edit','save_workspace_file','write_workspace_file')
      OR disabled IS NULL OR reason IS NULL OR char_length(trim(reason)) NOT BETWEEN 1 AND 500
      OR reason ~ '[[:cntrl:]]' THEN RETURN 'invalidToolPolicy'; END IF;
  config := workbench_admin.config_state(session_token,target);
  IF config IS NULL THEN RETURN 'notFound'; END IF;
  IF NOT disabled AND config->'platform'->'tools'->>tool_name='2' THEN
    RETURN 'toolDisabledByPlatform';
  END IF;
  draft := config->'document';
  rules := coalesce(draft->'tools','{}'::jsonb);
  IF disabled THEN rules := jsonb_set(rules, ARRAY[tool_name], '2'::jsonb);
  ELSE rules := rules - tool_name;
  END IF;
  draft := jsonb_set(draft, '{tools}', rules);
  outcome := workbench_admin.publish_config(session_token,target,(config->>'version')::uuid,
    (config->'effective'->>'platformVersion')::uuid,NULL,draft,reason);
  RETURN coalesce(outcome->>'error','ok');
END $$;

REVOKE EXECUTE ON FUNCTION workbench_admin.disabled_tools(text,uuid),
  workbench_admin.set_tool_policy(text,uuid,text,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.disabled_tools(text,uuid),
  workbench_admin.set_tool_policy(text,uuid,text,boolean,text) TO workbench_web;
