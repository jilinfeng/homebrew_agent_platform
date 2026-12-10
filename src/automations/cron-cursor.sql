ALTER TABLE p2_tasks ADD COLUMN IF NOT EXISTS cron_after timestamptz NOT NULL DEFAULT clock_timestamp();
