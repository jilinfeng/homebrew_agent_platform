GRANT UPDATE(explicit_evidence) ON p3_memories TO workbench_worker,workbench_web;

-- A check that produced no model call still counts as a turn in the queue.
ALTER TABLE memory_pending ADD COLUMN checked_at timestamptz;
GRANT UPDATE(checked_at) ON memory_pending TO workbench_worker;
CREATE OR REPLACE FUNCTION workbench_scope.memory_due() RETURNS TABLE(workspace uuid,project uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  DELETE FROM public.memory_pending q WHERE q.due<=now() AND
    (q.queued<now()-CASE WHEN q.candidate THEN interval '30 days' ELSE interval '7 days' END OR NOT EXISTS
      (SELECT FROM public.memory_settings m WHERE m.workspace_id=q.workspace_id AND m.version=q.consent));
  SELECT q.workspace_id,q.project_id FROM public.memory_pending q
  WHERE q.due<=now()
  GROUP BY q.workspace_id,q.project_id
  ORDER BY coalesce(max(q.checked_at),min(q.queued)), (SELECT max(l.created_at) FROM workbench_usage.ledger l
    WHERE l.run_type='memory' AND l.workspace_id=q.workspace_id) NULLS FIRST,min(q.queued)
  LIMIT 32
$$;

CREATE OR REPLACE FUNCTION workbench_scope.memory_source_removed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE note record; votes integer; first_seen timestamptz; last_seen timestamptz; latest uuid;
  remaining uuid[]; keep_long boolean;
BEGIN
  FOR note IN SELECT * FROM public.p3_memories WHERE workspace_id=OLD.workspace_id
    AND evidence @> ARRAY[OLD.id] FOR UPDATE LOOP
    remaining := array_remove(note.explicit_evidence,OLD.id);
    -- An explicit statement may follow the first vote in the same session.
    WITH sessions AS (
      SELECT DISTINCT ON (session_id) id,created_at FROM public.p1_runs
      WHERE workspace_id=OLD.workspace_id AND id=ANY(note.evidence) AND id<>OLD.id
      ORDER BY session_id,created_at,id
    )
    SELECT count(*),min(created_at),max(created_at),(array_agg(id ORDER BY created_at DESC))[1]
      INTO votes,first_seen,last_seen,latest FROM sessions;
    keep_long := cardinality(remaining)>0 OR (note.kind='preference' AND votes>=3
      AND last_seen-first_seen BETWEEN interval '14 days' AND interval '90 days');
    UPDATE public.p3_memories SET evidence=array_remove(evidence,OLD.id),source_run=latest,
      explicit_evidence=remaining,standing=cardinality(remaining)>0,
      supported_at=last_seen,previous_hash=NULL,undo_until=now(),
      stage=CASE WHEN stage='archived' THEN stage WHEN keep_long THEN 'long' ELSE 'active' END,
      deadline=CASE WHEN stage='archived' THEN deadline
        WHEN keep_long THEN NULL WHEN votes<2 THEN now()
        ELSE last_seen+CASE WHEN kind='preference' THEN interval '90 days' ELSE interval '180 days' END END
    WHERE id=note.id;
  END LOOP;
  RETURN OLD;
END $$;
