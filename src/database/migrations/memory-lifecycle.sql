-- Body and undo data remain Markdown. Only lifecycle metadata and source references live here.
ALTER TABLE p3_memories
  ADD COLUMN stage text NOT NULL DEFAULT 'long' CHECK(stage IN ('active','long','archived')),
  ADD COLUMN deadline timestamptz,
  ADD COLUMN supported_at timestamptz,
  ADD COLUMN evidence uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN standing boolean NOT NULL DEFAULT false,
  ADD COLUMN previous_hash text,
  ADD COLUMN undo_until timestamptz;
-- Earlier releases kept just one reference and no signal strength. Preserve those notes.
UPDATE p3_memories SET evidence=ARRAY[source_run],supported_at=updated_at,standing=true WHERE source_run IS NOT NULL;
CREATE INDEX memory_deadline ON p3_memories(deadline) WHERE deadline IS NOT NULL;
CREATE INDEX memory_undo ON p3_memories(undo_until) WHERE undo_until IS NOT NULL;
CREATE INDEX memory_sources ON p3_memories USING gin(evidence);
GRANT UPDATE(stage,deadline,supported_at,evidence,standing,previous_hash,undo_until)
  ON p3_memories TO workbench_worker,workbench_web;
GRANT INSERT(stage,deadline,supported_at,evidence,standing) ON p3_memories TO workbench_worker;

-- An implicit signal may wait up to 30 days for an independent conversation.
ALTER TABLE memory_pending ADD COLUMN candidate boolean NOT NULL DEFAULT false;
GRANT UPDATE(candidate) ON memory_pending TO workbench_worker;
CREATE OR REPLACE FUNCTION workbench_scope.memory_due() RETURNS TABLE(workspace uuid,project uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  DELETE FROM public.memory_pending q WHERE q.due<=now() AND
    (q.queued<now()-CASE WHEN q.candidate THEN interval '30 days' ELSE interval '7 days' END OR NOT EXISTS
      (SELECT FROM public.memory_settings m WHERE m.workspace_id=q.workspace_id AND m.version=q.consent));
  SELECT q.workspace_id,q.project_id FROM public.memory_pending q
  WHERE q.due<=now()
  GROUP BY q.workspace_id,q.project_id
  ORDER BY (SELECT max(l.created_at) FROM workbench_usage.ledger l
    WHERE l.run_type='memory' AND l.workspace_id=q.workspace_id) NULLS FIRST,min(q.queued)
  LIMIT 32
$$;

CREATE FUNCTION workbench_scope.memory_maintenance() RETURNS TABLE(workspace uuid,project uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT workspace_id,project_id FROM public.p3_memories
  WHERE deadline<=now() OR undo_until<=now()
  GROUP BY workspace_id,project_id ORDER BY min(least(deadline,undo_until)) LIMIT 64
$$;

-- The Worker cannot issue arbitrary DELETEs on memory records.
CREATE FUNCTION workbench_scope.purge_archived(target uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  DELETE FROM public.p3_memories WHERE workspace_id=workbench_scope.workspace()
    AND project_id IS NOT DISTINCT FROM target AND stage='archived' AND deadline<=now()
$$;
REVOKE ALL ON FUNCTION workbench_scope.memory_maintenance(),workbench_scope.purge_archived(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.memory_maintenance(),workbench_scope.purge_archived(uuid) TO workbench_worker;

-- Never wait for the next sweep to stop using a note whose sources disappeared.
CREATE FUNCTION workbench_scope.memory_source_removed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE note record; votes integer; first_seen timestamptz; last_seen timestamptz; latest uuid;
BEGIN
  FOR note IN SELECT * FROM public.p3_memories WHERE workspace_id=OLD.workspace_id
    AND evidence @> ARRAY[OLD.id] FOR UPDATE LOOP
    SELECT count(DISTINCT session_id),min(created_at),max(created_at),(array_agg(id ORDER BY created_at DESC))[1]
      INTO votes,first_seen,last_seen,latest FROM public.p1_runs
      WHERE workspace_id=OLD.workspace_id AND id=ANY(note.evidence) AND id<>OLD.id;
    UPDATE public.p3_memories SET evidence=array_remove(evidence,OLD.id),source_run=latest,
      supported_at=last_seen, previous_hash=NULL,undo_until=now(),
      stage=CASE WHEN stage='archived' OR standing THEN stage
        WHEN kind='preference' AND votes>=3 AND last_seen-first_seen BETWEEN interval '14 days' AND interval '90 days'
        THEN 'long' ELSE 'active' END,
      deadline=CASE WHEN stage='archived' THEN deadline
        WHEN votes=0 OR (NOT standing AND votes<2) THEN now()
        WHEN standing OR (kind='preference' AND votes>=3 AND last_seen-first_seen BETWEEN interval '14 days' AND interval '90 days') THEN NULL
        ELSE last_seen+CASE WHEN kind='preference' THEN interval '90 days' ELSE interval '180 days' END END
    WHERE id=note.id;
  END LOOP;
  RETURN OLD;
END $$;
CREATE TRIGGER memory_source_removed BEFORE DELETE ON p1_runs FOR EACH ROW EXECUTE FUNCTION workbench_scope.memory_source_removed();

-- A cutoff also fences in-flight batches for topics that have not produced a note yet.
ALTER TABLE memory_blocks ADD COLUMN cutoff timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD COLUMN permanent boolean NOT NULL DEFAULT true;
CREATE POLICY block_manage ON memory_blocks TO workbench_web
  USING(workspace_id=workbench_scope.workspace() AND workspace_id=workbench_scope.user_workspace())
  WITH CHECK(workspace_id=workbench_scope.workspace() AND workspace_id=workbench_scope.user_workspace());
GRANT SELECT,UPDATE(cutoff,permanent) ON memory_blocks TO workbench_web;
