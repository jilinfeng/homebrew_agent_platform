ALTER TABLE memory_settings ADD COLUMN organizer text,
  ADD COLUMN collect_since timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE p3_memories ADD COLUMN source_run uuid,
  ADD FOREIGN KEY(source_run,workspace_id) REFERENCES p1_runs(id,workspace_id) ON DELETE SET NULL (source_run);
GRANT INSERT(source_run),UPDATE(source_run) ON p3_memories TO workbench_worker;
GRANT UPDATE(source_run) ON p3_memories TO workbench_web;
ALTER TABLE p1_sessions ADD COLUMN last_finished timestamptz;
CREATE INDEX memory_idle_sessions ON p1_sessions(last_finished DESC);
CREATE TABLE memory_pending (
  run_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  FOREIGN KEY(run_id,workspace_id) REFERENCES p1_runs(id,workspace_id) ON DELETE CASCADE,
  FOREIGN KEY(project_id,workspace_id) REFERENCES p5_projects(id,workspace_id) ON DELETE CASCADE,
  consent uuid NOT NULL, queued timestamptz DEFAULT clock_timestamp(),
  due timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 minutes'
);
CREATE INDEX memory_due ON memory_pending(due, workspace_id, project_id);
ALTER TABLE memory_pending ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoped_pending ON memory_pending TO workbench_worker USING (workspace_id=workbench_scope.workspace());
GRANT SELECT,DELETE,UPDATE(due) ON memory_pending TO workbench_worker;

CREATE FUNCTION workbench_scope.memory_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.p1_sessions SET last_finished=clock_timestamp() WHERE id=NEW.session_id;
  IF NEW.status='completed' AND NOT NEW.cancel_requested AND
    NOT EXISTS (SELECT FROM public.p2_runs WHERE execution_id=NEW.id) THEN
    INSERT INTO public.memory_pending(run_id,workspace_id,project_id,consent)
      SELECT NEW.id,m.workspace_id,s.project_id,m.version
      FROM public.memory_settings m JOIN public.p1_sessions s ON s.workspace_id=m.workspace_id
      WHERE s.id=NEW.session_id AND m.workspace_id=NEW.workspace_id AND NOT s.temporary
        AND m.enabled AND m.organizer IS NOT NULL AND NEW.created_at>=m.collect_since
        AND (s.project_id IS NULL OR s.project_id<>ALL(m.excluded))
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Skipped memory registration (%)', SQLSTATE;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_enqueue AFTER UPDATE OF status ON p1_runs FOR EACH ROW
  WHEN (NEW.status IN ('completed','failed','cancelled') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION workbench_scope.memory_enqueue();

CREATE FUNCTION workbench_scope.memory_reset() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public.memory_pending WHERE workspace_id=NEW.workspace_id;
  NEW.collect_since := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER memory_reset BEFORE UPDATE ON memory_settings FOR EACH ROW EXECUTE FUNCTION workbench_scope.memory_reset();

ALTER TABLE workbench_usage.ledger DROP CONSTRAINT ledger_run_type_check,
  ADD CONSTRAINT ledger_run_type_check CHECK(run_type IN ('chat','automation','evaluation','memory')),
  ADD COLUMN memory_project uuid;
CREATE INDEX memory_attempts ON workbench_usage.ledger(created_at DESC) WHERE run_type='memory';

CREATE FUNCTION workbench_scope.memory_due() RETURNS TABLE(workspace uuid,project uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  DELETE FROM public.memory_pending q WHERE q.due<=now() AND
    (q.queued<now()-interval '7 days' OR NOT EXISTS
      (SELECT FROM public.memory_settings m WHERE m.workspace_id=q.workspace_id AND m.version=q.consent));
  SELECT q.workspace_id,q.project_id FROM public.memory_pending q
  WHERE q.due<=now()
  GROUP BY q.workspace_id,q.project_id
  ORDER BY (SELECT max(l.created_at) FROM workbench_usage.ledger l
    WHERE l.run_type='memory' AND l.workspace_id=q.workspace_id) NULLS FIRST,min(q.queued)
  LIMIT 32
$$;

CREATE FUNCTION workbench_scope.memory_admit(project uuid, model_name text, batch uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := workbench_scope.workspace(); moment timestamptz; month_start date; lim jsonb; usage record;
BEGIN
  IF w IS NULL OR NOT pg_try_advisory_xact_lock(421816,1) THEN RETURN 'busy'; END IF;
  PERFORM workbench_usage.lock_scope(w);
  moment := clock_timestamp();
  month_start := workbench_usage.cycle(moment);
  IF EXISTS(SELECT FROM public.p1_runs WHERE status IN ('queued','running') AND
      (approval IS NULL OR approval_decision IS NOT NULL))
    OR EXISTS(SELECT FROM public.p1_sessions WHERE last_finished>moment-interval '2 minutes')
    OR EXISTS(SELECT FROM public.p2_runs WHERE status IN ('queued','running'))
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
  IF usage.n>=30 OR usage.tokens+6800>204000 OR usage.last_call>moment-interval '60 seconds' THEN RETURN 'global'; END IF;
  IF usage.own>=3 OR usage.own_tokens+6800>20400 OR usage.own_last>moment-interval '6 hours'
    OR usage.scope_last>moment-interval '12 hours' THEN RETURN 'cooldown'; END IF;
  lim := workbench_usage.effective(w);
  SELECT count(*) AS calls, sum(CASE WHEN state IN ('reserved','started') THEN reserved_tokens ELSE charged_tokens END) AS tokens,
    sum(charged_tokens) FILTER (WHERE run_type='memory') AS monthly INTO usage
    FROM workbench_usage.ledger WHERE workspace_id=w AND cycle=month_start AND metric='model'
      AND state IN ('reserved','started','settled');
  IF coalesce(usage.monthly,0)+6800>300000 OR usage.calls+1>(lim->>'monthModelCalls')::bigint*0.8
    OR coalesce(usage.tokens,0)+6800>(lim->>'monthTokens')::bigint*0.8
    OR (lim->>'runTokens')::bigint<6800 OR (lim->>'runModelCalls')::bigint<1 THEN RETURN 'budget'; END IF;
  -- Commit the worst case before network I/O. A lost Worker cannot release a possibly sent call.
  INSERT INTO workbench_usage.ledger(id,workspace_id,run_type,run_id,operation_id,cycle,metric,model,
    memory_project,state,reserved_tokens,charged_tokens,quality,outcome,settled_at)
    VALUES(batch,w,'memory',batch,batch,month_start,'model',model_name,project,'settled',6800,6800,'unknown','unknown',moment);
  RETURN 'ok';
END $$;

CREATE FUNCTION workbench_scope.memory_settle(batch uuid, tokens bigint, success boolean)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  UPDATE workbench_usage.ledger SET observed_tokens=tokens,charged_tokens=coalesce(tokens,6800),
    quality=CASE WHEN tokens IS NULL THEN 'unknown' ELSE 'reported' END,
    outcome=CASE WHEN success THEN 'completed' ELSE 'failed' END,settled_at=clock_timestamp()
    WHERE id=batch AND workspace_id=workbench_scope.workspace() AND run_type='memory' AND outcome='unknown'
$$;
REVOKE ALL ON FUNCTION workbench_scope.memory_due(),workbench_scope.memory_admit(uuid,text,uuid),
  workbench_scope.memory_settle(uuid,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.memory_due(),workbench_scope.memory_admit(uuid,text,uuid),
  workbench_scope.memory_settle(uuid,bigint,boolean) TO workbench_worker;

CREATE TABLE memory_blocks (
  workspace_id uuid REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  topic text NOT NULL, PRIMARY KEY(workspace_id,topic)
);
ALTER TABLE memory_blocks ENABLE ROW LEVEL SECURITY;
CREATE POLICY block_owner ON memory_blocks FOR INSERT TO workbench_web
  WITH CHECK (workspace_id=workbench_scope.workspace() AND workspace_id=workbench_scope.user_workspace());
CREATE POLICY block_reader ON memory_blocks FOR SELECT TO workbench_worker USING(workspace_id=workbench_scope.workspace());
GRANT INSERT ON memory_blocks TO workbench_web;
GRANT SELECT ON memory_blocks TO workbench_worker;
