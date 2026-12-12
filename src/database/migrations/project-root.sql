-- Never resume an approval or queued job with a broader file scope.
DO $$
BEGIN
  IF EXISTS (SELECT FROM p1_runs WHERE work_dir <> '' AND status IN ('queued','running'))
    OR EXISTS (SELECT FROM p2_runs WHERE work_dir <> '' AND status IN ('queued','running','publishing')) THEN
    RAISE EXCEPTION 'Finish or cancel pending runs scoped to a project subdirectory before upgrading';
  END IF;
END $$;

-- A scheduled job must not automatically gain access to sibling directories.
UPDATE p2_tasks SET status='paused', revision=revision+1
  WHERE work_dir <> '' AND status='active' AND kind IN ('once','cron');
ALTER TABLE p2_tasks DROP COLUMN work_dir;
ALTER TABLE p2_runs DROP COLUMN work_dir;

-- Old relative /work/ links refer to the original subdirectory, never to a new execution scope.
ALTER TABLE p1_runs RENAME COLUMN work_dir TO legacy_link_base;
