-- Migration date: 2026-12-12
-- Snapshot the rows exposed to the model on each user turn. Removed documents
-- must stay in the snapshot. NULL identifies turns written before this change.
alter table public.tabular_review_chat_messages
  add column if not exists source_document_ids uuid[];
