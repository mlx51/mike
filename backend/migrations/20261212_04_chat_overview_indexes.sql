-- Migration date: 2026-12-12
-- migrate:no-transaction
-- Build the two activity indexes online before switching get_chats_overview.

create index concurrently if not exists chats_standalone_user_activity_idx
  on public.chats(user_id, updated_at desc, id)
  where project_id is null and archived_at is null;

create index concurrently if not exists chats_project_activity_idx
  on public.chats(project_id, updated_at desc, id)
  where project_id is not null and archived_at is null;
