-- Migration date: 2026-12-12
-- migrate:no-transaction
-- A matching prefix and range for standalone library bulk selection.
create index concurrently if not exists documents_library_user_seek_idx
  on public.documents(user_id,id) where project_id is null;
