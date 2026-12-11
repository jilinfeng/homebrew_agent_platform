CREATE SCHEMA workbench_usage;
REVOKE ALL ON SCHEMA workbench_usage FROM PUBLIC;

CREATE TABLE workbench_usage.settings (
  singleton boolean PRIMARY KEY CHECK (singleton),
  timezone text NOT NULL
);
DO $$
DECLARE zone text := current_setting('workbench.usage_timezone');
BEGIN
  IF NOT EXISTS (SELECT FROM pg_timezone_names WHERE name=zone) THEN
    RAISE EXCEPTION 'Invalid WORKBENCH_BUDGET_TIMEZONE';
  END IF;
  INSERT INTO workbench_usage.settings VALUES (true, zone);
END $$;

CREATE TABLE workbench_usage.budgets (
  workspace_id uuid REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (workspace_id),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  limits jsonb NOT NULL
);
INSERT INTO workbench_usage.budgets(limits) VALUES ('{}');

CREATE TABLE workbench_usage.ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  run_type text NOT NULL CHECK (run_type IN ('chat','automation','evaluation')),
  run_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  cycle date NOT NULL,
  metric text NOT NULL CHECK (metric IN ('model','tool')),
  model text CHECK (model IN ('qwen','deepseek','glm')),
  tool text,
  state text NOT NULL CHECK (state IN ('reserved','started','settled','released','denied')),
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  charged_tokens bigint NOT NULL DEFAULT 0 CHECK (charged_tokens >= 0),
  observed_tokens bigint CHECK (observed_tokens >= 0),
  quality text CHECK (quality IN ('reported','estimated','unknown')),
  outcome text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  UNIQUE (workspace_id,run_type,run_id,metric,operation_id)
);
CREATE INDEX usage_month ON workbench_usage.ledger(workspace_id,cycle,metric);
CREATE INDEX usage_month_recent ON workbench_usage.ledger(cycle,created_at DESC,id DESC);
CREATE INDEX usage_unfinished ON workbench_usage.ledger(workspace_id,run_type,run_id) WHERE state IN ('reserved','started');

CREATE FUNCTION workbench_usage.cycle(at_time timestamptz) RETURNS date
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT date_trunc('month', at_time AT TIME ZONE timezone)::date FROM workbench_usage.settings
$$;

CREATE FUNCTION workbench_usage.effective(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT p.limits || coalesce(w.limits, '{}'::jsonb) FROM workbench_usage.budgets p
    LEFT JOIN workbench_usage.budgets w ON w.workspace_id=target WHERE p.workspace_id IS NULL
$$;

-- The caller passes its execution id. Project automations delegate to the chat Worker
-- but share the parent automation's ledger and budget attribution.
CREATE FUNCTION workbench_usage.execution(execution_type text, target uuid)
RETURNS TABLE(run_type text, run_id uuid, allowed boolean) LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN a.id IS NULL THEN 'chat' ELSE 'automation' END, coalesce(a.id,c.id),
    c.status='running' AND NOT c.cancel_requested AND (a.id IS NULL OR (a.status='running' AND NOT a.cancel_requested))
  FROM public.p1_runs c LEFT JOIN public.p2_runs a ON a.execution_id=c.id AND a.workspace_id=c.workspace_id
  WHERE execution_type='chat' AND c.id=target AND c.workspace_id=workbench_scope.workspace()
  UNION ALL
  SELECT 'automation', a.id, a.status='running' AND NOT a.cancel_requested
  FROM public.p2_runs a WHERE execution_type='automation' AND a.id=target AND a.execution_id IS NULL
    AND a.workspace_id=workbench_scope.workspace()
$$;

CREATE FUNCTION workbench_usage.lock_scope(target uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF target IS NULL THEN
    PERFORM pg_advisory_xact_lock(421806, 0);
  ELSE
    PERFORM pg_advisory_xact_lock_shared(421806, 0);
    PERFORM pg_advisory_xact_lock(hashtextextended(target::text,421806));
  END IF;
END $$;

CREATE FUNCTION workbench_scope.reserve_usage(execution_type text, target uuid, operation uuid,
  measure text, model_name text, tool_name text, input_estimate bigint, output_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE workspace uuid := workbench_scope.workspace(); run record; ticket uuid;
  cycle_start date; limits jsonb; run_used record; month_used record;
  metric_limit text; reason text; granted integer := 0;
BEGIN
  IF workspace IS NULL OR operation IS NULL OR measure IS NULL OR measure NOT IN ('model','tool') OR
    input_estimate IS NULL OR output_limit IS NULL OR input_estimate NOT BETWEEN 0 AND 100000000 OR output_limit NOT BETWEEN 0 AND 10000000 OR
    (measure='model' AND (model_name IS NULL OR output_limit<1 OR tool_name IS NOT NULL)) OR
    (measure='tool' AND (tool_name IS NULL OR length(tool_name)>128 OR input_estimate<>0 OR output_limit<>0)) THEN
    RAISE invalid_parameter_value;
  END IF;
  PERFORM workbench_usage.lock_scope(workspace);
  SELECT * INTO run FROM workbench_usage.execution(execution_type,target);
  IF NOT FOUND OR NOT run.allowed THEN RETURN '{"error":"stopped"}'; END IF;
  IF EXISTS (SELECT FROM workbench_usage.ledger l WHERE l.workspace_id=workspace
    AND l.run_type=run.run_type AND l.run_id=run.run_id AND l.metric=measure AND l.operation_id=operation) THEN
    RETURN '{"error":"usageOperationDuplicate"}';
  END IF;

  cycle_start := workbench_usage.cycle(clock_timestamp());
  limits := workbench_usage.effective(workspace);
  metric_limit := CASE WHEN measure='model' THEN 'ModelCalls' ELSE 'ToolCalls' END;
  SELECT count(*) AS calls, coalesce(sum(CASE WHEN l.state IN ('reserved','started') THEN l.reserved_tokens ELSE l.charged_tokens END),0) AS tokens
    INTO run_used FROM workbench_usage.ledger l WHERE l.workspace_id=workspace AND l.run_type=run.run_type
    AND l.run_id=run.run_id AND l.metric=measure AND l.state IN ('reserved','started','settled');
  SELECT count(*) AS calls, coalesce(sum(CASE WHEN l.state IN ('reserved','started') THEN l.reserved_tokens ELSE l.charged_tokens END),0) AS tokens
    INTO month_used FROM workbench_usage.ledger l WHERE l.workspace_id=workspace
    AND l.cycle=cycle_start AND l.metric=measure AND l.state IN ('reserved','started','settled');

  IF run_used.calls >= (limits->>('run'||metric_limit))::bigint THEN reason := 'run'||metric_limit||'Exceeded';
  ELSIF month_used.calls >= (limits->>('month'||metric_limit))::bigint THEN reason := 'month'||metric_limit||'Exceeded';
  ELSIF measure='model' THEN
    granted := greatest(0, least(output_limit,
      (limits->>'runTokens')::bigint - run_used.tokens - input_estimate,
      (limits->>'monthTokens')::bigint - month_used.tokens - input_estimate));
    IF granted=0 THEN
      reason := CASE WHEN (limits->>'runTokens')::bigint <= run_used.tokens + input_estimate
        THEN 'runTokensExceeded' ELSE 'monthTokensExceeded' END;
    END IF;
  END IF;

  INSERT INTO workbench_usage.ledger(workspace_id,run_type,run_id,operation_id,cycle,metric,model,tool,state,reserved_tokens,outcome,settled_at)
    VALUES(workspace,run.run_type,run.run_id,operation,cycle_start,measure,model_name,tool_name,
      CASE WHEN reason IS NULL THEN 'reserved' ELSE 'denied' END,
      CASE WHEN reason IS NULL AND measure='model' THEN input_estimate+granted ELSE 0 END,
      reason,CASE WHEN reason IS NOT NULL THEN clock_timestamp() END) RETURNING id INTO ticket;
  IF reason IS NOT NULL THEN RETURN jsonb_build_object('error',reason); END IF;
  RETURN jsonb_build_object('id',ticket,'maxTokens',granted);
END $$;

CREATE FUNCTION workbench_scope.start_usage(ticket uuid, execution_type text, target uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE run record;
BEGIN
  IF workbench_scope.workspace() IS NULL THEN RETURN false; END IF;
  PERFORM workbench_usage.lock_scope(workbench_scope.workspace());
  SELECT * INTO run FROM workbench_usage.execution(execution_type,target);
  IF NOT FOUND OR NOT run.allowed THEN RETURN false; END IF;
  UPDATE workbench_usage.ledger l SET state='started'
    WHERE l.id=ticket AND l.workspace_id=workbench_scope.workspace() AND l.run_type=run.run_type
      AND l.run_id=run.run_id AND l.state='reserved';
  RETURN FOUND;
END $$;

CREATE FUNCTION workbench_scope.settle_usage(ticket uuid, observed bigint, estimated bigint, result text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF result IS NULL OR result NOT IN ('completed','failed','unknown') OR observed<0 OR estimated<0 THEN RAISE invalid_parameter_value; END IF;
  IF workbench_scope.workspace() IS NULL THEN RETURN; END IF;
  PERFORM workbench_usage.lock_scope(workbench_scope.workspace());
  UPDATE workbench_usage.ledger l SET
    state=CASE WHEN l.state='reserved' THEN 'released' ELSE 'settled' END,
    observed_tokens=CASE WHEN l.state='started' AND l.metric='model' THEN observed END,
    charged_tokens=CASE WHEN l.state='started' AND l.metric='model' THEN
      coalesce(observed,least(estimated,l.reserved_tokens),l.reserved_tokens) ELSE 0 END,
    quality=CASE WHEN l.state='started' AND l.metric='model' THEN
      CASE WHEN observed IS NOT NULL THEN 'reported' WHEN estimated IS NOT NULL THEN 'estimated' ELSE 'unknown' END END,
    outcome=result, settled_at=clock_timestamp()
  WHERE l.id=ticket AND l.workspace_id=workbench_scope.workspace() AND l.state IN ('reserved','started');
END $$;

CREATE FUNCTION workbench_scope.recover_usage(execution_type text, target uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE run record;
BEGIN
  IF workbench_scope.workspace() IS NULL THEN RETURN; END IF;
  PERFORM workbench_usage.lock_scope(workbench_scope.workspace());
  SELECT * INTO run FROM workbench_usage.execution(execution_type,target);
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE workbench_usage.ledger l SET
    state=CASE WHEN l.state='reserved' THEN 'released' ELSE 'settled' END,
    charged_tokens=CASE WHEN l.state='started' THEN l.reserved_tokens ELSE 0 END,
    quality=CASE WHEN l.state='started' AND l.metric='model' THEN 'unknown' END,
    outcome=CASE WHEN l.state='reserved' THEN 'abandoned' ELSE 'unknown' END, settled_at=clock_timestamp()
  WHERE l.workspace_id=workbench_scope.workspace() AND l.run_type=run.run_type AND l.run_id=run.run_id
    AND l.state IN ('reserved','started');
END $$;

CREATE FUNCTION workbench_admin.usage_budget(session_token text,target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF target IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN NULL; END IF;
  RETURN (SELECT jsonb_build_object('version',b.version,'platformVersion',p.version,'platform',p.limits,
    'limits',coalesce(b.limits,'{}'::jsonb),'effective',workbench_usage.effective(target),'timezone',s.timezone,
    'month',to_char(workbench_usage.cycle(now()),'YYYY-MM'),
    'resetAt',(workbench_usage.cycle(now())+interval '1 month') AT TIME ZONE s.timezone)
    FROM workbench_usage.settings s,workbench_usage.budgets p
    LEFT JOIN workbench_usage.budgets b ON b.workspace_id IS NOT DISTINCT FROM target WHERE p.workspace_id IS NULL);
END $$;

CREATE FUNCTION workbench_admin.save_usage_budget(session_token text,target uuid,expected uuid,expected_platform uuid,
  policy jsonb,note text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; active workbench_usage.budgets; current_platform uuid; next_version uuid;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' OR note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN
    RETURN '{"error":"invalidBudget"}';
  END IF;
  IF EXISTS(SELECT FROM jsonb_each(policy) p WHERE p.key NOT IN ('runTokens','monthTokens','runModelCalls','monthModelCalls','runToolCalls','monthToolCalls')
    OR jsonb_typeof(p.value)<>'number' OR p.value::text !~ '^[0-9]{1,12}$') THEN RETURN '{"error":"invalidBudget"}'; END IF;
  IF target IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN '{"error":"notFound"}'; END IF;
  PERFORM workbench_usage.lock_scope(target);
  SELECT * INTO active FROM workbench_usage.budgets b WHERE b.workspace_id IS NOT DISTINCT FROM target;
  SELECT version INTO current_platform FROM workbench_usage.budgets WHERE workspace_id IS NULL;
  IF active.version IS DISTINCT FROM expected OR current_platform IS DISTINCT FROM expected_platform THEN RETURN '{"error":"staleBudget"}'; END IF;
  IF coalesce(active.limits,'{}'::jsonb)=policy THEN RETURN jsonb_build_object('version',active.version); END IF;
  INSERT INTO workbench_usage.budgets(workspace_id,limits) VALUES(target,policy)
    ON CONFLICT(workspace_id) DO UPDATE SET limits=excluded.limits,version=excluded.version RETURNING version INTO next_version;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'usage_budget',note,
      jsonb_build_object('before',coalesce(active.limits,'{}'::jsonb),'after',policy,'afterVersion',next_version),'succeeded');
  RETURN jsonb_build_object('version',next_version);
END $$;

CREATE FUNCTION workbench_admin.usage_report(session_token text,target uuid,month_start date,filter_run uuid,
  filter_type text,filter_model text,page_offset integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN (WITH filtered AS (
    SELECT l.* FROM workbench_usage.ledger l
    WHERE (l.cycle=coalesce(month_start,workbench_usage.cycle(now())) OR (filter_run IS NOT NULL AND month_start IS NULL))
      AND (target IS NULL OR l.workspace_id=target) AND (filter_run IS NULL OR l.run_id=filter_run)
      AND (filter_type IS NULL OR l.run_type=filter_type) AND (filter_model IS NULL OR l.model=filter_model)
  ), page AS (
    SELECT l.id,l.workspace_id AS "workspaceId",l.run_type AS "runType",l.run_id AS "runId",l.metric,l.model,l.tool,
      l.state,l.quality,l.outcome,l.reserved_tokens AS "reservedTokens",l.charged_tokens AS "chargedTokens",
      l.observed_tokens AS "observedTokens",l.created_at AS "createdAt"
    FROM filtered l ORDER BY l.created_at DESC,l.id DESC LIMIT 31 OFFSET page_offset
  ) SELECT jsonb_build_object('items',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p."createdAt" DESC,p.id DESC) FROM page p),'[]'),
    'summary',(SELECT jsonb_build_object(
      'modelCalls',count(*) FILTER(WHERE metric='model' AND state='settled'),
      'toolCalls',count(*) FILTER(WHERE metric='tool' AND state='settled'),
      'tokens',coalesce(sum(charged_tokens),0),'reportedTokens',coalesce(sum(observed_tokens),0),
      'reservedTokens',coalesce(sum(reserved_tokens) FILTER(WHERE state IN ('reserved','started')),0),
      'reservedCalls',count(*) FILTER(WHERE state IN ('reserved','started')),
      'denied',count(*) FILTER(WHERE state='denied'),
      'estimated',count(*) FILTER(WHERE quality='estimated'),'unknown',count(*) FILTER(WHERE quality='unknown')) FROM filtered)));
END $$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workbench_usage FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION workbench_scope.reserve_usage(text,uuid,uuid,text,text,text,bigint,integer),
  workbench_scope.start_usage(uuid,text,uuid),workbench_scope.settle_usage(uuid,bigint,bigint,text),workbench_scope.recover_usage(text,uuid),
  workbench_admin.usage_budget(text,uuid),workbench_admin.save_usage_budget(text,uuid,uuid,uuid,jsonb,text),
  workbench_admin.usage_report(text,uuid,date,uuid,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.reserve_usage(text,uuid,uuid,text,text,text,bigint,integer),
  workbench_scope.start_usage(uuid,text,uuid),workbench_scope.settle_usage(uuid,bigint,bigint,text),workbench_scope.recover_usage(text,uuid) TO workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_admin.usage_budget(text,uuid),workbench_admin.save_usage_budget(text,uuid,uuid,uuid,jsonb,text),
  workbench_admin.usage_report(text,uuid,date,uuid,text,text,integer) TO workbench_web;
