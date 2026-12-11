ALTER TABLE p1_runs
  ADD COLUMN thinking_level text CHECK (
    thinking_level IS NULL
    OR (model = 'deepseek' AND thinking_level IN ('off', 'low', 'high', 'max'))
    OR (model = 'glm' AND thinking_level IN ('low', 'high', 'max'))
    OR (model = 'qwen' AND thinking_level IN ('off', 'on'))
  ),
  ADD COLUMN thinking text NOT NULL DEFAULT '',
  ADD COLUMN usage jsonb;

GRANT UPDATE (thinking, usage) ON p1_runs TO workbench_worker;
