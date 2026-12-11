ALTER TABLE p1_runs
  ADD COLUMN approval jsonb,
  ADD COLUMN approval_decision text CHECK (approval_decision IN ('approve','reject')),
  ADD COLUMN approval_executing boolean NOT NULL DEFAULT false;
GRANT UPDATE (approval,approval_decision,approval_executing) ON p1_runs TO workbench_worker;

-- Keep the session writer reservation while letting another run use this Worker.
CREATE OR REPLACE FUNCTION workbench_scope.chat_candidates()
RETURNS TABLE(session_id uuid, workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.session_id,r.workspace_id FROM public.p1_runs r
  WHERE r.status IN ('queued','running') AND (
    r.approval IS NULL OR r.approval_decision IS NOT NULL OR r.cancel_requested
    OR (r.approval->>'expiresAt')::timestamptz <= now()
    OR workbench_scope.role_for(r.workspace_id,r.actor_id) IS NULL
    OR EXISTS (SELECT FROM public.p5_chat_sandbox_slots s WHERE s.run_id=r.id)
  ) ORDER BY r.created_at,r.id
$$;

-- The Web role may record a decision only for the authenticated requester.
CREATE FUNCTION workbench_scope.decide_approval(target uuid, request_id uuid, choice text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE previous text; next_seq integer; workspace uuid := workbench_scope.workspace();
BEGIN
  IF choice IS NULL OR choice NOT IN ('approve','reject') OR workbench_scope.actor_role() IS NULL THEN RETURN false; END IF;
  SELECT r.approval_decision INTO previous FROM public.p1_runs r
    WHERE r.id=target AND r.workspace_id=workspace AND r.actor_id=workbench_scope.actor()
      AND r.status='running' AND NOT r.cancel_requested AND r.approval->>'id'=request_id::text
      AND (r.approval->>'expiresAt')::timestamptz > clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF previous IS NOT NULL THEN RETURN previous=choice; END IF;
  UPDATE public.p1_runs SET approval_decision=choice, seq=seq+1 WHERE id=target RETURNING seq INTO next_seq;
  INSERT INTO public.p1_events(run_id,workspace_id,seq,payload) VALUES
    (target,workspace,next_seq,jsonb_build_object('approvalId',request_id,'approvalDecision',choice,
     'decidedBy',workbench_scope.actor(),'decidedAt',clock_timestamp()));
  RETURN true;
END $$;
REVOKE EXECUTE ON FUNCTION workbench_scope.decide_approval(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.decide_approval(uuid,uuid,text) TO workbench_web;
