-- Both services must observe the authorized destination. Missing snapshots fail closed.
ALTER TABLE p1_runs ADD COLUMN organizer_target text, ADD COLUMN organizer_finished_target text;
GRANT UPDATE (organizer_finished_target) ON p1_runs TO workbench_worker;

-- Pre-migration entries cannot prove which organizer was active when submitted.
DELETE FROM memory_pending;

CREATE OR REPLACE FUNCTION workbench_scope.memory_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.p1_sessions SET last_finished=clock_timestamp() WHERE id=NEW.session_id;
  IF NEW.status='completed' AND NOT NEW.cancel_requested AND
    NOT EXISTS (SELECT FROM public.p2_runs WHERE execution_id=NEW.id) THEN
    INSERT INTO public.memory_pending(run_id,workspace_id,project_id,consent)
      SELECT NEW.id,m.workspace_id,s.project_id,m.version
      FROM public.memory_settings m JOIN public.p1_sessions s ON s.workspace_id=m.workspace_id
      WHERE s.id=NEW.session_id AND m.workspace_id=NEW.workspace_id AND NOT s.temporary
        AND m.enabled AND NEW.created_at>=m.collect_since
        AND NEW.organizer_target=NEW.organizer_finished_target
        AND NEW.organizer_target=m.organizer || ':' || (m.endpoints->>m.organizer)
        AND (s.project_id IS NULL OR s.project_id<>ALL(m.excluded))
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Skipped memory registration (%)', SQLSTATE;
  RETURN NEW;
END $$;
