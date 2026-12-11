ALTER TABLE public.p1_runs ADD COLUMN approval_mode text NOT NULL DEFAULT 'ask'
  CHECK (approval_mode IN ('ask','auto'));

-- Bash and workspace saves still require approval under the worker's built-in rules.
-- Store those rules as inherited so an administrator can explicitly require a manual decision.
INSERT INTO workbench_config.revisions(document)
SELECT jsonb_set(current.document, '{tools}', normalized.tools)
FROM workbench_config.head(NULL) current
CROSS JOIN LATERAL (
  SELECT jsonb_object_agg(key, CASE
    WHEN key IN ('bash','save_workspace_file','write_workspace_file') AND value='1'::jsonb THEN '0'::jsonb
    ELSE value END) AS tools
  FROM jsonb_each(current.document->'tools')
) normalized
WHERE current.document->'tools' IS DISTINCT FROM normalized.tools;

CREATE OR REPLACE FUNCTION workbench_config.effective(target uuid, override_document jsonb DEFAULT NULL)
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
  SELECT jsonb_object_agg(p.key, greatest(p.value::integer, coalesce((local_doc->'tools'->>p.key)::integer, 0))) INTO rules
    FROM jsonb_each_text(platform.document->'tools') p;
  RETURN jsonb_build_object('platformVersion', platform.id, 'workspaceVersion', local_revision.id,
    'models', enabled_models, 'defaultModel', default_model, 'capabilities', caps, 'tools', rules,
    'skillPins', coalesce(local_doc->'skillPins', '{}'::jsonb));
END $$;
