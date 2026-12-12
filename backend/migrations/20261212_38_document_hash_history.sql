-- Migration date: 2026-12-12
-- contract: Neither this new history table nor its trigger was accessible in any prior release.
create table if not exists public.document_version_hashes (
  id bigint generated always as identity primary key,
  version_id uuid not null references public.document_versions(id) on delete cascade,
  content_sha256 text,
  observed_at timestamptz not null default clock_timestamp(),
  baseline boolean not null default false
);
create index if not exists document_version_hashes_version_idx
  on public.document_version_hashes(version_id,id);
alter table public.document_version_hashes enable row level security;
revoke all on public.document_version_hashes from public, anon, authenticated, service_role;
grant select,insert on public.document_version_hashes to service_role;

create or replace function public.record_document_version_hash()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if old.content_sha256 is not distinct from new.content_sha256 then return null; end if;
    -- First write after upgrade. Capture the last known value without a
    -- table-wide backfill or claiming to know when those bytes were saved.
    if not exists (select from public.document_version_hashes where version_id = old.id) then
      insert into public.document_version_hashes(version_id,content_sha256,baseline)
        values(old.id,old.content_sha256,true);
    end if;
  end if;
  insert into public.document_version_hashes(version_id,content_sha256)
    values(new.id,new.content_sha256);
  return null;
end;
$$;
revoke all on function public.record_document_version_hash() from public, anon, authenticated;
grant execute on function public.record_document_version_hash() to service_role;

drop trigger if exists record_document_version_hash on public.document_versions;
create trigger record_document_version_hash after insert or update of content_sha256
  on public.document_versions for each row execute function public.record_document_version_hash();
