ALTER TABLE memory_pending ADD COLUMN awaiting boolean NOT NULL DEFAULT false;
GRANT UPDATE(awaiting) ON memory_pending TO workbench_worker;
ALTER TABLE memory_settings ADD COLUMN semantic boolean NOT NULL DEFAULT false;
ALTER TABLE workbench_usage.ledger ADD COLUMN memory_usage jsonb;
CREATE INDEX usage_recent_by_model ON workbench_usage.ledger(model,settled_at DESC)
  WHERE metric='model' AND run_type<>'memory';

-- Only aggregate counters, never prompts or memory text. Do not charge these twice.
CREATE FUNCTION workbench_scope.settle_with_memory(ticket uuid, observed bigint, estimated bigint, result text, injected integer, guidance integer,
  definitions integer, results integer, followup boolean, estimate integer)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT workbench_scope.settle_usage(ticket,observed,estimated,result);
  UPDATE workbench_usage.ledger SET memory_usage=jsonb_build_object(
    'injectedBytes',injected,'guidanceBytes',guidance,'toolBytes',definitions,
    'resultBytes',results,'followup',followup,'estimatedTokens',estimate)
  WHERE id=ticket AND workspace_id=workbench_scope.workspace() AND metric='model'
    AND run_type IN ('chat','automation') AND state='settled' AND memory_usage IS NULL
$$;
REVOKE ALL ON FUNCTION workbench_scope.settle_with_memory(uuid,bigint,bigint,text,integer,integer,integer,integer,boolean,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.settle_with_memory(uuid,bigint,bigint,text,integer,integer,integer,integer,boolean,integer) TO workbench_worker;

DROP FUNCTION workbench_scope.memory_admit(uuid,text,uuid);
CREATE FUNCTION workbench_scope.memory_admit(project uuid, model_name text, batch uuid, expanded boolean, isolated boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := workbench_scope.workspace(); moment timestamptz; month_start date; lim jsonb; usage record;
  cost integer := CASE WHEN expanded THEN 10000 ELSE 6800 END;
BEGIN
  IF expanded IS NULL OR isolated IS NULL OR model_name IS NULL OR
    NOT EXISTS(SELECT FROM public.memory_settings WHERE workspace_id=w AND enabled AND organizer=model_name
      AND (NOT expanded OR semantic)) THEN RETURN 'disabled'; END IF;
  IF w IS NULL OR NOT pg_try_advisory_xact_lock(421816,1) THEN RETURN 'busy'; END IF;
  PERFORM workbench_usage.lock_scope(w);
  moment := clock_timestamp();
  month_start := workbench_usage.cycle(moment);
  IF EXISTS(SELECT FROM public.p1_runs WHERE status IN ('queued','running') AND (NOT isolated OR model=model_name) AND
      (approval IS NULL OR approval_decision IS NOT NULL))
    OR (NOT isolated AND EXISTS(SELECT FROM public.p1_sessions WHERE last_finished>moment-interval '2 minutes'))
    OR (isolated AND EXISTS(SELECT FROM workbench_usage.ledger WHERE metric='model' AND run_type<>'memory'
      AND model=model_name AND settled_at>moment-interval '2 minutes'))
    OR EXISTS(SELECT FROM public.p2_runs WHERE (NOT isolated OR model=model_name) AND status IN ('queued','running'))
    THEN RETURN 'busy'; END IF;

  IF (SELECT count(*)=3 AND bool_and(recent.outcome IN ('failed','unknown')) FROM (
    SELECT outcome FROM workbench_usage.ledger WHERE run_type='memory' AND model=model_name
      AND created_at>moment-interval '24 hours' ORDER BY created_at DESC LIMIT 3
  ) recent) THEN RETURN 'global'; END IF;
  SELECT count(*) AS n, sum(charged_tokens) AS tokens, max(created_at) AS last_call,
    count(*) FILTER (WHERE workspace_id=w) AS own,
    sum(charged_tokens) FILTER (WHERE workspace_id=w) AS own_tokens,
    max(created_at) FILTER (WHERE workspace_id=w) AS own_last,
    max(created_at) FILTER (WHERE workspace_id=w AND memory_project IS NOT DISTINCT FROM project) AS scope_last
    INTO usage FROM workbench_usage.ledger WHERE run_type='memory' AND created_at>moment-interval '24 hours';
  IF usage.n>=30 OR usage.tokens+cost>204000 OR usage.last_call>moment-interval '60 seconds' THEN RETURN 'global'; END IF;
  IF usage.own>=(CASE WHEN expanded THEN 4 ELSE 3 END) OR usage.own_tokens+cost>(CASE WHEN expanded THEN 40000 ELSE 20400 END) OR usage.own_last>moment-interval '6 hours'
    OR usage.scope_last>moment-(CASE WHEN expanded THEN interval '6 hours' ELSE interval '12 hours' END) THEN RETURN 'cooldown'; END IF;
  lim := workbench_usage.effective(w);
  SELECT count(*) AS calls, sum(CASE WHEN state IN ('reserved','started') THEN reserved_tokens ELSE charged_tokens END) AS tokens,
    sum(charged_tokens) FILTER (WHERE run_type='memory') AS monthly INTO usage
    FROM workbench_usage.ledger WHERE workspace_id=w AND cycle=month_start AND metric='model'
      AND state IN ('reserved','started','settled');
  IF coalesce(usage.monthly,0)+cost>(CASE WHEN expanded THEN 1200000 ELSE 300000 END) OR usage.calls+1>(lim->>'monthModelCalls')::bigint*0.8
    OR coalesce(usage.tokens,0)+cost>(lim->>'monthTokens')::bigint*0.8
    OR (lim->>'runTokens')::bigint<cost OR (lim->>'runModelCalls')::bigint<1 THEN RETURN 'budget'; END IF;
  -- Commit the worst case before network I/O. A lost Worker cannot release a possibly sent call.
  INSERT INTO workbench_usage.ledger(id,workspace_id,run_type,run_id,operation_id,cycle,metric,model,
    memory_project,state,reserved_tokens,charged_tokens,quality,outcome,settled_at)
    VALUES(batch,w,'memory',batch,batch,month_start,'model',model_name,project,'settled',cost,cost,'unknown','unknown',moment);
  RETURN 'ok';
END $$;

CREATE OR REPLACE FUNCTION workbench_scope.memory_settle(batch uuid, tokens bigint, success boolean)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  UPDATE workbench_usage.ledger SET observed_tokens=tokens,charged_tokens=coalesce(tokens,reserved_tokens),
    quality=CASE WHEN tokens IS NULL THEN 'unknown' ELSE 'reported' END,
    outcome=CASE WHEN success THEN 'completed' ELSE 'failed' END,settled_at=clock_timestamp()
    WHERE id=batch AND workspace_id=workbench_scope.workspace() AND run_type='memory' AND outcome='unknown'
$$;
REVOKE ALL ON FUNCTION workbench_scope.memory_admit(uuid,text,uuid,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.memory_admit(uuid,text,uuid,boolean,boolean) TO workbench_worker;
