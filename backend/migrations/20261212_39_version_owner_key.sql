-- Migration date: 2026-12-12
-- migrate:no-transaction
-- PostgreSQL requires a unique key over exactly the referenced columns.
create unique index concurrently if not exists document_versions_id_owner_key
  on public.document_versions(id, document_id);
