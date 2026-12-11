ALTER TABLE p1_runs ADD COLUMN workspace_writes boolean NOT NULL DEFAULT false;

CREATE TABLE p5_model_credentials (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  model text NOT NULL CHECK (model IN ('qwen', 'deepseek', 'glm')),
  ciphertext text NOT NULL,
  PRIMARY KEY (workspace_id, model)
);
ALTER TABLE p5_model_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY p5_model_credential_worker ON p5_model_credentials FOR SELECT TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()));
GRANT SELECT ON p5_model_credentials TO workbench_worker;

-- A tenant has one workspace. The broker serializes admission across Workers.
CREATE TABLE p5_chat_sandbox_slots (
  run_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  active boolean NOT NULL DEFAULT false,
  FOREIGN KEY (run_id, workspace_id) REFERENCES p1_runs(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX p5_chat_sandbox_one_per_workspace ON p5_chat_sandbox_slots(workspace_id) WHERE active;
CREATE TABLE p5_chat_sandbox_turns (
  workspace_id uuid PRIMARY KEY REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL
);
ALTER TABLE p5_chat_sandbox_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE p5_chat_sandbox_turns ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION workbench_scope.reserve_chat_sandbox(target uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  workspace uuid := workbench_scope.workspace();
  winner uuid;
  admitted boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(1658234948);
  IF NOT EXISTS (
    SELECT FROM public.p1_runs r WHERE r.id = target AND r.workspace_id = workspace
      AND r.status = 'running' AND NOT r.cancel_requested AND workbench_scope.run_allowed(r.actor_id)
  ) THEN
    RETURN 'stopped';
  END IF;
  SELECT active INTO admitted FROM public.p5_chat_sandbox_slots WHERE run_id = target;
  IF admitted THEN RETURN 'active'; END IF;
  IF NOT FOUND THEN
    IF (SELECT count(*) FROM public.p5_chat_sandbox_slots WHERE workspace_id = workspace AND NOT active) >= 2 THEN
      RETURN 'limited';
    END IF;
    INSERT INTO public.p5_chat_sandbox_slots(run_id, workspace_id) VALUES (target, workspace);
  END IF;
  IF (SELECT count(*) FROM public.p5_chat_sandbox_slots WHERE active) >= 2 THEN
    RETURN 'queued';
  END IF;
  SELECT s.run_id INTO winner
  FROM public.p5_chat_sandbox_slots s
  JOIN public.p1_runs r ON r.id = s.run_id
  LEFT JOIN public.p5_chat_sandbox_turns t ON t.workspace_id = s.workspace_id
  WHERE NOT s.active AND r.status = 'running' AND NOT r.cancel_requested
    AND (r.actor_id IS NULL OR workbench_scope.role_for(s.workspace_id, r.actor_id) IS NOT NULL)
    AND NOT EXISTS (SELECT FROM public.p5_chat_sandbox_slots a WHERE a.workspace_id = s.workspace_id AND a.active)
  ORDER BY t.granted_at NULLS FIRST, s.queued_at, s.run_id LIMIT 1;
  IF winner IS DISTINCT FROM target THEN RETURN 'queued'; END IF;
  UPDATE public.p5_chat_sandbox_slots SET active = true WHERE run_id = target;
  INSERT INTO public.p5_chat_sandbox_turns VALUES (workspace, clock_timestamp())
    ON CONFLICT (workspace_id) DO UPDATE SET granted_at = EXCLUDED.granted_at;
  RETURN 'active';
END $$;

CREATE FUNCTION workbench_scope.chat_sandbox_slot(target uuid, release boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE admitted boolean;
BEGIN
  IF release THEN PERFORM pg_advisory_xact_lock(1658234948); END IF;
  SELECT active INTO admitted FROM public.p5_chat_sandbox_slots
    WHERE run_id = target AND workspace_id = workbench_scope.workspace();
  IF NOT FOUND THEN RETURN 'none'; END IF;
  IF release THEN
    DELETE FROM public.p5_chat_sandbox_slots WHERE run_id = target AND workspace_id = workbench_scope.workspace();
  END IF;
  RETURN CASE WHEN admitted THEN 'active' ELSE 'queued' END;
END $$;

REVOKE EXECUTE ON FUNCTION workbench_scope.reserve_chat_sandbox(uuid), workbench_scope.chat_sandbox_slot(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.reserve_chat_sandbox(uuid), workbench_scope.chat_sandbox_slot(uuid, boolean) TO workbench_worker;
