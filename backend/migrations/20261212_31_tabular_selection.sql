-- Migration date: 2026-12-12
-- contract: New functions have no prior callers. Restrict them to the backend.
-- Caller authenticates and applies the document and workspace policy before
-- supplying the proposed rows. PostgreSQL commits one complete grid or none.
-- A stale plan requires fresh input. PT409 tells PostgREST to return a conflict without retrying.
create or replace function public.save_tabular_selection(
  p_review_id uuid, p_expected_updated_at timestamptz, p_patch jsonb, p_rows jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  saved public.tabular_reviews;
  patch public.tabular_reviews;
  expected uuid[];
  actual uuid[];
  prior_org uuid;
  target_id uuid := coalesce(p_review_id, gen_random_uuid());
begin
  prior_org := public.lock_tabular_write(target_id, p_patch);
  if p_review_id is null then
    patch := jsonb_populate_record(null::public.tabular_reviews, p_patch);
    insert into public.tabular_reviews(id,user_id,title,model,columns_config,document_ids,
      project_id,skill_id,document_grouping,org_id)
    values(target_id,patch.user_id,patch.title,patch.model,patch.columns_config,patch.document_ids,
      patch.project_id,patch.skill_id,patch.document_grouping,patch.org_id)
    returning * into saved;
  else
    select * into saved from public.tabular_reviews r where r.id=p_review_id for update;
    if not found or saved.org_id is distinct from prior_org
        or saved.updated_at is distinct from p_expected_updated_at then
      raise exception 'Review changed while editing' using errcode = 'PT409';
    end if;
    patch := jsonb_populate_record(saved, p_patch);
    update public.tabular_reviews r set title=patch.title, model=patch.model,
      columns_config=patch.columns_config, document_ids=patch.document_ids,
      project_id=patch.project_id, org_id=patch.org_id, document_grouping=patch.document_grouping,
      updated_at=greatest(clock_timestamp(),saved.updated_at + interval '1 microsecond')
    where r.id=p_review_id returning * into saved;
  end if;

  if p_rows is not null then
    -- Retain an unchanged row by ID. Replacing its identity would cascade
    -- delete all the paid-for cells attached to it.
    delete from public.tabular_review_rows r where r.review_id=saved.id and not exists (
      select from jsonb_to_recordset(p_rows) as plan(keep uuid) where plan.keep=r.id
    );
    update public.tabular_review_rows r set sort_index=plan.position
      from jsonb_to_recordset(p_rows) as plan(keep uuid, position integer)
      where r.review_id=saved.id and r.id=plan.keep and r.sort_index<>plan.position;
    with plan as materialized (
      select gen_random_uuid() new_id, p.* from jsonb_to_recordset(p_rows)
        as p(keep uuid, position integer, label text, row_type text, folder_id uuid,
             library_folder_id uuid, document_id uuid, sources uuid[])
      where p.keep is null
    ), inserted as (
      insert into public.tabular_review_rows
        (id,review_id,label,row_type,folder_id,library_folder_id,document_id,sort_index)
      select new_id,saved.id,label,row_type,folder_id,library_folder_id,document_id,position from plan
      returning tabular_review_rows.id
    )
    insert into public.tabular_review_row_sources(row_id,document_id,sort_index)
      select i.id, s.doc, s.ord-1 from inserted i join plan p on i.id=p.new_id
      cross join lateral unnest(p.sources) with ordinality s(doc,ord);
  end if;

  -- The JSON copy exists for rollback builds. A stale/missing document or
  -- partial plan must never commit a copy different from the actual sources.
  select array_agg(distinct d.doc::uuid order by d.doc::uuid) into expected
    from jsonb_array_elements_text(saved.document_ids) d(doc);
  select array_agg(distinct s.document_id order by s.document_id) into actual
    from public.tabular_review_rows r join public.tabular_review_row_sources s on s.row_id=r.id
    where r.review_id=saved.id;
  if expected is distinct from actual then
    raise exception 'Review sources changed' using errcode = 'PT409';
  end if;
  if p_rows is not null or p_patch ? 'columns_config' then
    perform public.sync_tabular_cells(saved.id);
  end if;
  return to_jsonb(saved);
end;
$$;
revoke all on function public.save_tabular_selection(uuid,timestamptz,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.save_tabular_selection(uuid,timestamptz,jsonb,jsonb) to service_role;

-- One legacy review per call, so an operator can repair large installations
-- in small transactions before switching readers. Never replace a row/cell.
create or replace function public.backfill_tabular_sources(p_review_id uuid)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  legacy jsonb;
  prior_org uuid;
  locked_org uuid;
begin
  prior_org := public.lock_tabular_write(p_review_id, null);
  select document_ids,org_id into legacy,locked_org from public.tabular_reviews where id=p_review_id for update;
  if not found then return; end if;
  if locked_org is distinct from prior_org then
    raise exception 'Review changed while editing' using errcode = 'PT409';
  end if;
  insert into public.tabular_review_row_sources(row_id,document_id)
    select id,document_id from public.tabular_review_rows where review_id=p_review_id and document_id is not null
    on conflict do nothing;

  -- Match the previous ? predicate exactly: canonical, case-sensitive UUID
  -- strings as elements, keys or a scalar. Skip malformed and deleted IDs.
  with raw as (
    select value #>> '{}' as key from jsonb_array_elements(
      case when jsonb_typeof(legacy)='array' then legacy else '[]'::jsonb end)
      where jsonb_typeof(value)='string'
    union select jsonb_object_keys(case when jsonb_typeof(legacy)='object' then legacy else '{}'::jsonb end)
    union select legacy #>> '{}' where jsonb_typeof(legacy)='string'
  ), missing as (
    select d.id, coalesce(nullif(v.filename,''),'Untitled document') label
      from raw join public.documents d on d.id=case
        when key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then key::uuid end
      left join public.document_versions v on v.id=d.current_version_id and v.document_id=d.id
      where not exists (
        select from public.tabular_review_rows r join public.tabular_review_row_sources s on s.row_id=r.id
        where r.review_id=p_review_id and s.document_id=d.id
      )
  ), inserted as (
    insert into public.tabular_review_rows(review_id,label,row_type,document_id,sort_index)
    select p_review_id,label,'document',id,
      coalesce((select max(sort_index) from public.tabular_review_rows where review_id=p_review_id),-1)
        +row_number() over (order by id)
      from missing returning id,document_id
  )
  insert into public.tabular_review_row_sources(row_id,document_id) select id,document_id from inserted;
end;
$$;
revoke all on function public.backfill_tabular_sources(uuid) from public,anon,authenticated;
grant execute on function public.backfill_tabular_sources(uuid) to service_role;

-- Preserve array and scalar wire shapes. Each structured event/column carries
-- its own version so a newly appended event can coexist with legacy events.
create or replace function public.version_payload_objects(payload jsonb)
returns jsonb language sql immutable strict set search_path = '' as $$
  select case jsonb_typeof(payload)
    when 'object' then '{"schema_version":1}'::jsonb || payload
    when 'array' then coalesce((select jsonb_agg(case when jsonb_typeof(value)='object'
      then '{"schema_version":1}'::jsonb || value else value end order by ordinality)
      from jsonb_array_elements(payload) with ordinality), '[]'::jsonb)
    else payload end;
$$;
revoke all on function public.version_payload_objects(jsonb) from public,anon,authenticated;
grant execute on function public.version_payload_objects(jsonb) to service_role;

create or replace function public.version_review_and_chat_json()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_table_name='tabular_reviews' then
    new.columns_config := public.version_payload_objects(new.columns_config);
  else
    new.content := public.version_payload_objects(new.content);
  end if;
  return new;
end;
$$;
revoke all on function public.version_review_and_chat_json() from public,anon,authenticated;
grant execute on function public.version_review_and_chat_json() to service_role;
drop trigger if exists version_columns on public.tabular_reviews;
create trigger version_columns before insert or update of columns_config on public.tabular_reviews
  for each row execute function public.version_review_and_chat_json();
do $$
declare tbl text;
begin
  foreach tbl in array array['chat_messages','word_chat_messages','tabular_review_chat_messages'] loop
    execute format('drop trigger if exists version_chat_content on public.%I',tbl);
    execute format('create trigger version_chat_content before insert or update of content on public.%I
      for each row execute function public.version_review_and_chat_json()',tbl);
  end loop;
end;
$$;
