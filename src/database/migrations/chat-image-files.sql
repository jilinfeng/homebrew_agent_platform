-- The migration callback has materialized and verified every object before this step.
ALTER TABLE public.p1_chat_images
  ALTER COLUMN sha256 SET NOT NULL,
  ALTER COLUMN file_path SET NOT NULL,
  ALTER COLUMN file_scope SET NOT NULL,
  ALTER COLUMN byte_size SET NOT NULL,
  ADD CONSTRAINT image_file_size CHECK (byte_size BETWEEN 1 AND 10485760),
  ADD CONSTRAINT image_file_digest CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT image_file_scope CHECK (file_scope IN ('workspace','project')),
  DROP COLUMN bytes;
CREATE INDEX chat_images_content ON public.p1_chat_images(workspace_id, sha256);
CREATE INDEX chat_images_path ON public.p1_chat_images(workspace_id, file_scope, file_path);
GRANT INSERT (sha256, byte_size, file_scope, file_path) ON public.p1_chat_images TO workbench_web;
DROP FUNCTION workbench_admin.chat_image_bytes(text, uuid);
