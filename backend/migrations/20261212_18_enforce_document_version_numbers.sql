-- Migration date: 2026-12-12
-- IF NOT EXISTS in the previous migration checks only the name. Do not
-- record success for an invalid index left behind by a cancelled build.
do $$
begin
  if not exists (
    select from pg_index
    where indrelid = 'public.document_versions'::regclass
      and indexrelid = to_regclass('public.document_versions_doc_version_unique')
      and indisvalid and indisready and indisunique and indimmediate
      and not indnullsnotdistinct and indpred is null and indexprs is null
      and indnatts = 2 and indnkeyatts = 2
      and pg_get_indexdef(indexrelid, 1, true) = 'document_id'
      and pg_get_indexdef(indexrelid, 2, true) = 'version_number'
  ) then
    raise exception 'Invalid document version index. See docs/document-version-repair.md';
  end if;
  if not exists (
    select from pg_constraint
    where conrelid = 'public.document_versions'::regclass
      and conname = 'document_versions_doc_version_unique'
      and conindid = 'public.document_versions_doc_version_unique'::regclass
      and contype = 'u' and convalidated
  ) then
    alter table public.document_versions
      add constraint document_versions_doc_version_unique
      unique using index document_versions_doc_version_unique;
  end if;
end;
$$;
