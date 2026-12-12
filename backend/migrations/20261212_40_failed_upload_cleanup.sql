-- Migration date: 2026-12-12
-- contract: Restrict this new function on creation. Existing binaries never call it.
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.documents'::regclass
                 and conname = 'documents_current_version_owner_fk') then
    -- Preserve ON DELETE SET NULL regardless of trigger order. Only the
    -- pointer is nullable, never the document id (PostgreSQL 15+).
    alter table public.documents add constraint documents_current_version_owner_fk
      foreign key (current_version_id, id)
      references public.document_versions(id, document_id)
      on delete set null (current_version_id) not valid;
  end if;
end $$;

-- A missing reply is ambiguous. Retrying the same conditional delete can
-- never enqueue work for a document with a published version.
create or replace function public.remove_failed_created_document(
  p_document_id uuid, p_user_id uuid, p_keys text[]
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare
  job_id uuid;
begin
  if coalesce(cardinality(p_keys),0) <> 2
     or p_keys[1] is null or p_keys[2] is null
     or p_keys[1] !~ ('^documents/' || p_user_id || '/' || p_document_id || '/source[.][a-zA-Z0-9]+$')
     or p_keys[2] <> 'converted-pdfs/' || p_user_id || '/' || p_document_id || '.pdf' then
    raise exception 'invalid failed upload keys' using errcode = '22023';
  end if;
  delete from public.documents
    where id = p_document_id and user_id = p_user_id
      and status = 'error' and current_version_id is null;
  if not found then return null; end if;
  insert into public.db_jobs(kind, payload, max_attempts)
    values ('storage.cleanup', jsonb_build_object('keys', p_keys, 'prefixes','[]'::jsonb), 8)
    returning id into job_id;
  return job_id;
end $$;
revoke execute on function public.remove_failed_created_document(uuid,uuid,text[]) from public, anon, authenticated;
grant execute on function public.remove_failed_created_document(uuid,uuid,text[]) to service_role;
