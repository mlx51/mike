-- Migration date: 2026-12-12
-- contract: Existing function signatures and execute grants remain unchanged.
-- Copy only missing references. Large installations can run the per-review
-- helper in batches after migration 31. Refuse an unbounded repair here.
do $$
declare
  item uuid;
  pending uuid[];
begin
  select array_agg(id) into pending from (
    select t.id from public.tabular_reviews t where
      exists(select from public.tabular_review_rows r where r.review_id=t.id and r.document_id is not null
        and not exists(select from public.tabular_review_row_sources s where s.row_id=r.id and s.document_id=r.document_id))
      or exists(
        select from (
          select value #>> '{}' k from jsonb_array_elements(
            case when jsonb_typeof(t.document_ids)='array' then t.document_ids else '[]'::jsonb end)
            where jsonb_typeof(value)='string'
          union all select jsonb_object_keys(case when jsonb_typeof(t.document_ids)='object' then t.document_ids else '{}'::jsonb end)
          union all select t.document_ids #>> '{}' where jsonb_typeof(t.document_ids)='string'
        ) raw join public.documents d on d.id=case
          when k ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then k::uuid end
        where not exists (
          select from public.tabular_review_rows r join public.tabular_review_row_sources s on s.row_id=r.id
          where r.review_id=t.id and s.document_id=d.id))
      limit 501
  ) candidates;
  if cardinality(pending)>500 then
    raise exception 'Backfill reviews in batches with public.backfill_tabular_sources(uuid) before retrying';
  end if;
  foreach item in array coalesce(pending,'{}'::uuid[]) loop
    perform public.backfill_tabular_sources(item);
  end loop;
end;
$$;

create or replace function public.document_referencing_items(p_document_id uuid)
returns table(kind text,item_id uuid,project_id uuid) language sql stable set search_path=public as $$
  with refs as (
    select 'chat'::text kind,m.chat_id item_id from public.chat_messages m
      where m.files @> jsonb_build_array(jsonb_build_object('document_id',p_document_id::text))
    union select 'tabular_review',row.review_id from public.tabular_review_row_sources source
      join public.tabular_review_rows row on row.id=source.row_id where source.document_id=p_document_id
  )
  select refs.kind,refs.item_id,case refs.kind when 'chat' then c.project_id else r.project_id end
  from refs
  left join public.chats c on refs.kind='chat' and c.id=refs.item_id
  left join public.tabular_reviews r on refs.kind='tabular_review' and r.id=refs.item_id;
$$;

create or replace function public.org_item_document_ids(p_kind text,p_item_id uuid)
returns table(document_id uuid) language sql stable set search_path=public as $$
  with item_chats as materialized (
    select c.id from public.chats c where p_kind='project' and c.project_id=p_item_id
    union all select p_item_id where p_kind='chat'
  ), item_reviews as materialized (
    select r.id from public.tabular_reviews r
    where (p_kind='project' and r.project_id=p_item_id) or (p_kind='tabular_review' and r.id=p_item_id)
  ), references_raw as (
    select d.id::text id from public.documents d where p_kind='project' and d.project_id=p_item_id
    union all select d.id::text from public.documents d where p_kind='skill' and d.skill_id=p_item_id
    union all select f.value->>'document_id'
      from item_chats c join public.chat_messages m on m.chat_id=c.id
      cross join lateral jsonb_array_elements(case when jsonb_typeof(m.files)='array' then m.files else '[]'::jsonb end) f
      where jsonb_typeof(f.value->'document_id')='string'
    union all select source.document_id::text from item_reviews r join public.tabular_review_rows row on row.review_id=r.id
      join public.tabular_review_row_sources source on source.row_id=row.id
  ), reference_ids as (
    select distinct case when id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then id::uuid end id
    from references_raw
  )
  select d.id from reference_ids ref
  cross join lateral (
    select existing.id from public.documents existing where existing.id=ref.id offset 0
  ) d;
$$;

create or replace function public.get_tabular_reviews_overview(
  p_user_id text,
  p_user_email text,
  p_project_id text,
  p_scope text,
  p_limit integer,
  p_offset integer,
  p_search_term text,
  p_sort_key text,
  p_sort_direction text,
  p_workspace text default null,
  p_owner_user_id text default null
)
returns table (
  id uuid,
  project_id uuid,
  user_id text,
  title text,
  columns_config jsonb,
  document_ids jsonb,
  skill_id uuid,
  created_at timestamptz,
  updated_at timestamptz,
  is_owner boolean,
  access_role text,
  document_count integer
)
language sql
stable
set search_path=public,pg_temp
as $$
  with visible_reviews as (
    select tr.*,access.role as list_access_role
    from public.review_list_access(p_user_id,p_user_email,p_project_id,p_workspace) access
    join public.tabular_reviews tr on tr.id=access.review_id
    where (p_project_id is null or tr.project_id = (case when p_project_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_project_id::uuid end))
      and public.workspace_matches(p_workspace, tr.org_id)
      and (p_owner_user_id is null or tr.user_id = (case when p_owner_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_owner_user_id::uuid end))
      and (
        coalesce(p_scope, 'all') = 'all'
        or (p_scope = 'in-project' and tr.project_id is not null)
        or (p_scope = 'standalone' and tr.project_id is null)
      )
      and (
        p_search_term is null
        or p_search_term = ''
        or lower(tr.title) like
          '%' ||
          replace(
            replace(
              replace(lower(p_search_term), '\', '\\'),
              '%',
              '\%'
            ),
            '_',
            '\_'
          ) ||
          '%'
          escape '\'
      )
  ),
  -- Page first. Document counts are computed for every visible review only
  -- when the caller sorts by them; otherwise only for the page's rows.
  page as materialized (
    select * from (
      select vr.*,
        case when p_sort_key = 'documents' then (
            select count(distinct s.document_id)::integer
            from public.tabular_review_rows r join public.tabular_review_row_sources s on s.row_id=r.id
            where r.review_id=vr.id
          ) end as sort_document_count
      from visible_reviews vr
    ) vr
    order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vr.title, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vr.title, '')) else null end desc,
    case when p_sort_key = 'columns' and p_sort_direction = 'asc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end asc,
    case when p_sort_key = 'columns' and p_sort_direction = 'desc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end desc,
    case when p_sort_key = 'documents' and p_sort_direction = 'asc' then vr.sort_document_count else null end asc,
    case when p_sort_key = 'documents' and p_sort_direction = 'desc' then vr.sort_document_count else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then coalesce(vr.updated_at, vr.created_at) else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then coalesce(vr.updated_at, vr.created_at) else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vr.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vr.created_at else null end desc,
    vr.created_at desc,
    vr.id asc
    limit greatest(coalesce(p_limit, 20), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select
    vr.id,
    vr.project_id,
    vr.user_id::text as user_id,
    vr.title,
    vr.columns_config,
    coalesce((select jsonb_agg(distinct s.document_id order by s.document_id)
       from public.tabular_review_rows r join public.tabular_review_row_sources s on s.row_id=r.id
       where r.review_id=vr.id), '[]'::jsonb),
    vr.skill_id,
    vr.created_at,
    vr.updated_at,
    coalesce(vr.user_id::text = p_user_id, false) as is_owner,
    vr.list_access_role as access_role,
    coalesce(vr.sort_document_count, (
            select count(distinct s.document_id)::integer
            from public.tabular_review_rows r join public.tabular_review_row_sources s on s.row_id=r.id
            where r.review_id=vr.id
          )) as document_count
  from page vr
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vr.title, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vr.title, '')) else null end desc,
    case when p_sort_key = 'columns' and p_sort_direction = 'asc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end asc,
    case when p_sort_key = 'columns' and p_sort_direction = 'desc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end desc,
    case when p_sort_key = 'documents' and p_sort_direction = 'asc' then vr.sort_document_count else null end asc,
    case when p_sort_key = 'documents' and p_sort_direction = 'desc' then vr.sort_document_count else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then coalesce(vr.updated_at, vr.created_at) else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then coalesce(vr.updated_at, vr.created_at) else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vr.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vr.created_at else null end desc,
    vr.created_at desc,
    vr.id asc;
$$;
