CREATE TABLE public.p1_chat_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 4),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  mime_type text NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 10485760),
  byte_size integer GENERATED ALWAYS AS (octet_length(bytes)) STORED,
  UNIQUE (run_id, position),
  FOREIGN KEY (run_id, workspace_id) REFERENCES public.p1_runs(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX p1_chat_images_workspace ON public.p1_chat_images(workspace_id);

ALTER TABLE public.p1_chat_images ENABLE ROW LEVEL SECURITY;
CREATE POLICY private_workspace ON public.p1_chat_images TO workbench_web
  USING (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()))
  WITH CHECK (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()));
CREATE POLICY p5_worker_scope ON public.p1_chat_images FOR SELECT TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()));

GRANT SELECT ON public.p1_chat_images TO workbench_web, workbench_worker;
GRANT INSERT (run_id, workspace_id, position, name, mime_type, bytes) ON public.p1_chat_images TO workbench_web;

CREATE FUNCTION workbench_admin.chat_image_bytes(session_token text, target uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN coalesce((SELECT sum(byte_size) FROM public.p1_chat_images WHERE workspace_id=target), 0);
END $$;
REVOKE ALL ON FUNCTION workbench_admin.chat_image_bytes(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.chat_image_bytes(text, uuid) TO workbench_web;
