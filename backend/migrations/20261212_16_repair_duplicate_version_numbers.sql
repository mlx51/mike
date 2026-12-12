-- Migration date: 2026-12-12
-- The June baseline can be recorded even when its uniqueness constraint is
-- absent. Only the later occurrences of a non-null number need a new label.
-- The parent lock is the same one acquired by create_document_version.
do $$
declare
  affected_id uuid;
begin
  if exists (select from pg_constraint
    where conrelid = 'public.document_versions'::regclass
      and conname = 'document_versions_doc_version_unique' and contype = 'u') then
    return;
  end if;

  for affected_id in
    select distinct document_id from public.document_versions
    where version_number is not null
    group by document_id, version_number having count(*) > 1
    order by document_id
  loop
    perform 1 from public.documents where id = affected_id for update;
    -- Recompute after any wait. Allocate above every occupied number, including
    -- deleted versions. Do not rewrite ids, storage keys, edit links or NULLs.
    with ranked as (
      select id, created_at,
        row_number() over (partition by version_number order by created_at, id) as occurrence,
        max(version_number) over () as highest
      from public.document_versions
      where document_id = affected_id and version_number is not null
    ), repairs as (
      select id, highest + row_number() over (order by created_at, id) as next_number
      from ranked where occurrence > 1
    )
    update public.document_versions v set version_number = r.next_number
    from repairs r where v.id = r.id;
  end loop;
end;
$$;
