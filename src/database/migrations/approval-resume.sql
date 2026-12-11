ALTER TABLE p1_runs ADD COLUMN approval_resume jsonb;
GRANT UPDATE (approval_resume) ON p1_runs TO workbench_worker;
