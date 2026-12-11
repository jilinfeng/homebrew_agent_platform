CREATE SCHEMA workbench_config;
REVOKE ALL ON SCHEMA workbench_config FROM PUBLIC;

CREATE TABLE workbench_config.revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  workspace_id uuid REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  document jsonb NOT NULL,
  restored_from uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX config_revisions_scope ON workbench_config.revisions(workspace_id, sequence DESC);
INSERT INTO workbench_config.revisions(document) VALUES ('{
  "defaultModel":"qwen", "models":["qwen","deepseek","glm"],
  "capabilities":{"skills":true,"context7":true,"web":true,"feishu":true},
  "tools":{"bash":1,"write":0,"edit":0,"save_workspace_file":1,"write_workspace_file":1}
}'::jsonb);
INSERT INTO workbench_config.revisions(workspace_id, document)
SELECT workspace_id, jsonb_build_object('tools', jsonb_object_agg(tool, 2))
FROM public.p5_disabled_tools GROUP BY workspace_id;
DELETE FROM public.p5_disabled_tools;

ALTER TABLE public.p5_model_credentials ALTER COLUMN ciphertext DROP NOT NULL,
  ADD COLUMN revision uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN enabled boolean NOT NULL DEFAULT true;
CREATE TABLE public.p5_feishu_credentials (
  workspace_id uuid PRIMARY KEY REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  ciphertext text,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  enabled boolean NOT NULL
);
ALTER TABLE public.p5_feishu_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY feishu_worker_scope ON public.p5_feishu_credentials FOR SELECT TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()));
GRANT SELECT ON public.p5_feishu_credentials TO workbench_worker;
REVOKE INSERT, UPDATE ON public.p3_context7 FROM workbench_web;
REVOKE UPDATE (enabled, credential, revision) ON public.p3_context7 FROM workbench_web;
-- Setup files created the old column grants explicitly.
ALTER TABLE workbench_admin.audit ALTER COLUMN workspace_id DROP NOT NULL;
ALTER TABLE public.p1_runs ADD COLUMN config_snapshot jsonb;
ALTER TABLE public.p2_runs ADD COLUMN config_snapshot jsonb;
GRANT UPDATE (config_snapshot) ON public.p1_runs, public.p2_runs TO workbench_worker;

CREATE FUNCTION workbench_config.head(target uuid) RETURNS workbench_config.revisions
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT r.* FROM workbench_config.revisions r
  WHERE r.workspace_id IS NOT DISTINCT FROM target ORDER BY r.sequence DESC LIMIT 1
$$;

CREATE FUNCTION workbench_config.effective(target uuid, override_document jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE platform workbench_config.revisions := workbench_config.head(NULL);
  local_revision workbench_config.revisions;
  local_doc jsonb; enabled_models jsonb; default_model text; caps jsonb; rules jsonb;
BEGIN
  IF target IS NOT NULL THEN local_revision := workbench_config.head(target); END IF;
  local_doc := coalesce(override_document, local_revision.document, '{}'::jsonb);
  SELECT coalesce(jsonb_agg(model ORDER BY ordinal), '[]'::jsonb) INTO enabled_models
    FROM jsonb_array_elements_text(platform.document->'models') WITH ORDINALITY m(model, ordinal)
    WHERE NOT local_doc ? 'models' OR local_doc->'models' ? model;
  default_model := local_doc->>'defaultModel';
  IF default_model IS NULL OR NOT enabled_models ? default_model THEN default_model := platform.document->>'defaultModel'; END IF;
  IF NOT enabled_models ? default_model THEN default_model := enabled_models->>0; END IF;
  SELECT jsonb_object_agg(p.key, p.value::boolean AND coalesce((local_doc->'capabilities'->>p.key)::boolean, true)) INTO caps
    FROM jsonb_each_text(platform.document->'capabilities') p;
  SELECT jsonb_object_agg(p.key, greatest(p.value::integer, coalesce((local_doc->'tools'->>p.key)::integer, 0),
    CASE WHEN p.key IN ('bash','save_workspace_file','write_workspace_file') THEN 1 ELSE 0 END)) INTO rules
    FROM jsonb_each_text(platform.document->'tools') p;
  RETURN jsonb_build_object('platformVersion', platform.id, 'workspaceVersion', local_revision.id,
    'models', enabled_models, 'defaultModel', default_model, 'capabilities', caps, 'tools', rules,
    'skillPins', coalesce(local_doc->'skillPins', '{}'::jsonb));
END $$;

CREATE FUNCTION workbench_scope.runtime_config() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT workbench_config.effective(workbench_scope.workspace())
  WHERE workbench_scope.workspace() IS NOT NULL
    AND (current_setting('role') = 'workbench_worker' OR session_user = 'workbench_worker'
      OR workbench_scope.workspace() = workbench_scope.user_workspace())
$$;

CREATE FUNCTION workbench_scope.model_binding_status() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT coalesce(jsonb_object_agg(c.model, c.enabled AND c.ciphertext IS NOT NULL), '{}'::jsonb)
    FROM public.p5_model_credentials c
    WHERE c.workspace_id=workbench_scope.workspace() AND c.workspace_id=workbench_scope.user_workspace()
$$;

CREATE FUNCTION workbench_admin.config_state(session_token text, target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE active workbench_config.revisions := workbench_config.head(target);
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF target IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('version', active.id, 'document', coalesce(active.document, '{}'::jsonb),
    'platform', (workbench_config.head(NULL)).document, 'effective', workbench_config.effective(target),
    'history', coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.sequence DESC) FROM (
      SELECT id, sequence, document, created_at AS "createdAt", restored_from AS "restoredFrom"
      FROM workbench_config.revisions r WHERE r.workspace_id IS NOT DISTINCT FROM target
      ORDER BY sequence DESC LIMIT 30) h), '[]'::jsonb),
    'skills', coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'version',v.version)
      ORDER BY v.name,v.created_at DESC) FROM public.p3_skill_versions v WHERE v.workspace_id=target), '[]'::jsonb));
END $$;

CREATE FUNCTION workbench_admin.run_config(session_token text, workspace uuid, target uuid, kind text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF kind='chat' THEN
    RETURN (SELECT config_snapshot FROM public.p1_runs WHERE workspace_id=workspace AND id=target);
  END IF;
  IF kind='automation' THEN
    RETURN (SELECT config_snapshot FROM public.p2_runs WHERE workspace_id=workspace AND id=target);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION workbench_admin.config_revision(session_token text, target uuid, version uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN (SELECT r.document FROM workbench_config.revisions r WHERE r.workspace_id IS NOT DISTINCT FROM target AND r.id=version);
END $$;

CREATE FUNCTION workbench_admin.publish_config(session_token text, target uuid, expected uuid, expected_platform uuid,
  source_version uuid, draft jsonb, note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; active workbench_config.revisions; platform workbench_config.revisions; published uuid;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN
    RETURN '{"error":"invalidReason"}';
  END IF;
  IF target IS NULL THEN
    PERFORM pg_advisory_xact_lock(421805, 0);
  ELSE
    IF NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN '{"error":"notFound"}'; END IF;
    PERFORM pg_advisory_xact_lock_shared(421805, 0);
    PERFORM pg_advisory_xact_lock(hashtextextended(target::text, 421805));
  END IF;
  active := workbench_config.head(target);
  platform := workbench_config.head(NULL);
  IF expected IS DISTINCT FROM active.id OR expected_platform IS DISTINCT FROM platform.id THEN
    RETURN '{"error":"staleConfiguration"}';
  END IF;
  IF source_version IS NOT NULL THEN
    SELECT r.document INTO draft FROM workbench_config.revisions r
      WHERE r.id=source_version AND r.workspace_id IS NOT DISTINCT FROM target;
    IF NOT FOUND THEN RETURN '{"error":"notFound"}'; END IF;
  END IF;
  IF draft IS NULL OR jsonb_typeof(draft)<>'object' THEN RETURN '{"error":"invalidConfiguration"}'; END IF;
  IF target IS NOT NULL AND EXISTS (
    SELECT FROM jsonb_each(coalesce(draft->'skillPins','{}'::jsonb)) p
    WHERE p.value <> 'false'::jsonb AND NOT EXISTS (
      SELECT FROM public.p3_skill_versions v WHERE v.workspace_id=target AND v.name=p.key AND to_jsonb(v.id)=p.value)
  ) THEN RETURN '{"error":"invalidSkillPin"}'; END IF;
  IF source_version IS NULL AND coalesce(active.document,'{}'::jsonb)=draft THEN
    RETURN jsonb_build_object('version', active.id);
  END IF;
  IF target IS NOT NULL AND active.id IS NULL THEN
    INSERT INTO workbench_config.revisions(workspace_id,document) VALUES(target,'{}'::jsonb) RETURNING id INTO active.id;
  END IF;
  INSERT INTO workbench_config.revisions(workspace_id,document,restored_from)
    VALUES(target,draft,source_version) RETURNING id INTO published;
  UPDATE public.p1_runs r SET approval_revoked=true
    WHERE (target IS NULL OR r.workspace_id=target) AND r.status='running' AND r.approval IS NOT NULL
      AND NOT r.approval_executing AND NOT r.approval_revoked
      AND (workbench_config.effective(r.workspace_id)->'tools'->>(r.approval->>'tool'))::integer=2;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,CASE WHEN source_version IS NULL THEN 'publish_config' ELSE 'rollback_config' END,
      note,jsonb_build_object('beforeVersion',active.id,'afterVersion',published,'restoredFrom',source_version),'succeeded');
  RETURN jsonb_build_object('version', published);
END $$;

CREATE FUNCTION workbench_admin.credential_rows(target uuid)
RETURNS TABLE(kind text, revision uuid, enabled boolean, ciphertext text)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT c.model,c.revision,c.enabled,c.ciphertext FROM public.p5_model_credentials c WHERE c.workspace_id=target
  UNION ALL SELECT 'context7',c.revision,c.enabled,c.credential FROM public.p3_context7 c WHERE c.workspace_id=target
  UNION ALL SELECT 'feishu',c.revision,c.enabled,c.ciphertext FROM public.p5_feishu_credentials c WHERE c.workspace_id=target
$$;

CREATE FUNCTION workbench_admin.credentials(session_token text, target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN NULL; END IF;
  RETURN coalesce((SELECT jsonb_object_agg(c.kind, jsonb_build_object('revision',c.revision,'enabled',c.enabled,
    'configured', c.ciphertext IS NOT NULL)) FROM workbench_admin.credential_rows(target) c), '{}'::jsonb);
END $$;

CREATE FUNCTION workbench_admin.credential_for_test(session_token text, target uuid, provider text)
RETURNS TABLE(revision uuid, enabled boolean, ciphertext text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT c.revision,c.enabled,c.ciphertext FROM workbench_admin.credential_rows(target) c WHERE c.kind=provider;
END $$;

CREATE FUNCTION workbench_admin.audit_credential_test(session_token text, target uuid, provider text, version uuid, connected boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'credential_test','连接测试',
      jsonb_build_object('provider',provider,'afterVersion',version),CASE WHEN connected THEN 'succeeded' ELSE 'failed' END);
END $$;

CREATE FUNCTION workbench_admin.change_credential(session_token text, target uuid, provider text, expected uuid,
  operation text, encrypted text, note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; previous record; revision_id uuid := gen_random_uuid();
  next_ciphertext text; next_enabled boolean;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF provider NOT IN ('qwen','deepseek','glm','context7','feishu') OR operation NOT IN ('bind','rotate','enable','disable','revoke')
    OR note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN
    RETURN '{"error":"invalidCredential"}';
  END IF;
  IF NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN '{"error":"notFound"}'; END IF;
  PERFORM pg_advisory_xact_lock_shared(421805, 0);
  PERFORM pg_advisory_xact_lock(hashtextextended(target::text, 421805));
  SELECT * INTO previous FROM workbench_admin.credential_rows(target) c WHERE c.kind=provider;
  IF previous.revision IS DISTINCT FROM expected THEN RETURN '{"error":"staleConfiguration"}'; END IF;
  IF (operation='bind' AND previous.ciphertext IS NOT NULL) OR
    (operation IN ('rotate','enable','disable','revoke') AND previous.ciphertext IS NULL) OR
    (operation IN ('bind','rotate') AND encrypted IS NULL) THEN RETURN '{"error":"invalidCredentialState"}'; END IF;
  next_ciphertext := CASE WHEN operation IN ('bind','rotate') THEN encrypted WHEN operation='revoke' THEN NULL ELSE previous.ciphertext END;
  next_enabled := CASE WHEN operation IN ('disable','revoke') THEN false WHEN operation IN ('bind','enable') THEN true ELSE previous.enabled END;
  IF provider='context7' THEN
    INSERT INTO public.p3_context7(workspace_id,enabled,credential,revision) VALUES(target,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id) DO UPDATE SET enabled=excluded.enabled,credential=excluded.credential,revision=excluded.revision;
  ELSIF provider='feishu' THEN
    INSERT INTO public.p5_feishu_credentials(workspace_id,enabled,ciphertext,revision) VALUES(target,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id) DO UPDATE SET enabled=excluded.enabled,ciphertext=excluded.ciphertext,revision=excluded.revision;
  ELSE
    INSERT INTO public.p5_model_credentials(workspace_id,model,enabled,ciphertext,revision) VALUES(target,provider,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id,model) DO UPDATE SET enabled=excluded.enabled,ciphertext=excluded.ciphertext,revision=excluded.revision;
  END IF;
  IF provider IN ('qwen','deepseek','glm') AND operation IN ('rotate','disable','revoke') THEN
    UPDATE public.p1_runs r SET approval_revoked=true
      WHERE r.workspace_id=target AND r.model=provider AND r.status='running' AND r.approval IS NOT NULL
        AND NOT r.approval_executing AND NOT r.approval_revoked;
  END IF;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'credential_'||operation,note,
      jsonb_build_object('provider',provider,'beforeVersion',previous.revision,'afterVersion',revision_id,'enabled',next_enabled),'succeeded');
  RETURN jsonb_build_object('revision',revision_id,'enabled',next_enabled,'configured',next_ciphertext IS NOT NULL);
END $$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workbench_config FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION workbench_scope.runtime_config(),workbench_scope.model_binding_status(),
  workbench_admin.config_state(text,uuid),workbench_admin.run_config(text,uuid,uuid,text),workbench_admin.config_revision(text,uuid,uuid),
  workbench_admin.publish_config(text,uuid,uuid,uuid,uuid,jsonb,text),workbench_admin.audit_credential_test(text,uuid,text,uuid,boolean),
  workbench_admin.credential_rows(uuid),workbench_admin.credentials(text,uuid),
  workbench_admin.credential_for_test(text,uuid,text),workbench_admin.change_credential(text,uuid,text,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.runtime_config() TO workbench_web,workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.model_binding_status(),workbench_admin.config_state(text,uuid),
  workbench_admin.run_config(text,uuid,uuid,text),workbench_admin.config_revision(text,uuid,uuid),
  workbench_admin.audit_credential_test(text,uuid,text,uuid,boolean),
  workbench_admin.publish_config(text,uuid,uuid,uuid,uuid,jsonb,text),workbench_admin.credentials(text,uuid),
  workbench_admin.credential_for_test(text,uuid,text),workbench_admin.change_credential(text,uuid,text,uuid,text,text,text) TO workbench_web;
