-- Migration date: 2026-12-12
-- migrate:no-transaction
-- Match the constraint name so a healthy installation needs no second index.
create unique index concurrently if not exists document_versions_doc_version_unique
  on public.document_versions (document_id, version_number);
